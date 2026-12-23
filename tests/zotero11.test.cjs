const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function fixture(pane, tabs) {
  const scope = { Zotero: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../full-text-dock.js'), 'utf8'), scope);
  const shown = [];
  const dock = new scope.ZoteroMineruFullTextDock({
    plugin: {}, views: new Map(), resolveItem: item => item,
    showItem: (page, item) => shown.push([page.id, item.id]), unmount() {},
  });
  const element = id => ({ id, remove() {}, append() {}, removeEventListener() {} });
  const win = {
    ZoteroPane: pane, Zotero_Tabs: tabs, addEventListener() {}, removeEventListener() {},
    document: {
      documentElement: element(), createElementNS: element,
      getElementById: id => id === 'zotero-reader' ? null : element(id),
    },
  };
  dock.attach = (page, nav, kind, state) => ({ page, nav, kind, state, wrapper: element() });
  dock.setActive = (entry, active) => { entry.active = active; };
  return { dock, win, shown, element };
}

test('Zotero 11 reader-only window can gain, switch and unload independent library views', () => {
  const pane = { libraryViews: [] };
  const { dock, win, shown, element } = fixture(pane, { selectedIsLibrary: false });
  const state = dock.addToWindow(win);
  assert.ok(state.reader);
  assert.equal(state.libraries.size, 0);
  const original = () => 42;
  const view = id => ({
    getElement: name => element(name + id), itemSelected: original,
    itemsView: { getSelectedItems: () => [{ id }] },
  });
  const a = view(1), b = view(2);
  win.Zotero_Tabs.selectedIsLibrary = true;
  for (const v of [a, b]) {
    pane.libraryView = v;
    dock.addLibraryView(win, v);
    dock.open(win, v.itemsView.getSelectedItems()[0]);
  }
  assert.equal(a.itemSelected(), 42);
  assert.deepEqual(shown, [1, 2, 1].map(id => ['zotero-item-pane-content' + id, id]));
  dock.removeLibraryView(win, a);
  assert.equal(a.itemSelected, original);
  assert.equal(state.libraries.size, 1);
  dock.removeFromWindow(win);
  assert.equal(b.itemSelected, original);
});

test('legacy single-library windows still read the pane selection', () => {
  const { dock, win } = fixture({ getSelectedItems: () => [{ id: 7 }] }, { selectedType: 'library' });
  const state = dock.addToWindow(win);
  assert.equal(dock.selectedItem(dock.activeLibrary(state)).id, 7);
  assert.ok(dock.isLibrary(win));
});
