const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { test } = require('node:test');

test('Locale detection and English translations for menus and preferences', () => {
  const mineruSource = fs.readFileSync(path.join(__dirname, '../mineru.js'), 'utf8');
  const prefSource = fs.readFileSync(path.join(__dirname, '../preferences.js'), 'utf8');

  // English context
  const enContext = {
    URL, Headers, AbortController, Uint8Array, setTimeout, clearTimeout,
    Zotero: {
      locale: 'en-US',
      debug() {},
      logError() {},
      Prefs: { get: () => "", set: () => {} }
    }
  };
  vm.createContext(enContext);
  vm.runInContext(mineruSource, enContext);
  vm.runInContext(prefSource, enContext);

  assert.equal(enContext.ZoteroMineru.isEnglishLocale(), true);
  assert.equal(enContext.ZoteroMineruPreferences.isEnglishLocale(), true);

  const menus = enContext.ZoteroMineru.getContextMenuDefinitions();
  assert.equal(menus[0].label, "Parse PDF with MinerU and Save as Attachment");
  assert.equal(menus[1].label, "Reparse PDF with MinerU");
  assert.equal(menus[2].label, "Convert MinerU Document to Note");
  assert.equal(menus[3].label, "Summarize with AI");
  assert.equal(menus[4].label, "Translate with AI");

  // Chinese context
  const zhContext = {
    URL, Headers, AbortController, Uint8Array, setTimeout, clearTimeout,
    Zotero: {
      locale: 'zh-CN',
      debug() {},
      logError() {},
      Prefs: { get: () => "", set: () => {} }
    }
  };
  vm.createContext(zhContext);
  vm.runInContext(mineruSource, zhContext);
  vm.runInContext(prefSource, zhContext);

  assert.equal(zhContext.ZoteroMineru.isEnglishLocale(), false);
  assert.equal(zhContext.ZoteroMineruPreferences.isEnglishLocale(), false);

  const zhMenus = zhContext.ZoteroMineru.getContextMenuDefinitions();
  assert.equal(zhMenus[0].label, "使用 MinerU 解析 PDF 并保存为附件");
  assert.equal(zhMenus[1].label, "使用 MinerU 重新解析 PDF");

  for (const [locale, reparseMenu] of [['en-US', menus[1]], ['zh-CN', zhMenus[1]]]) {
    const fluent = fs.readFileSync(path.join(__dirname, '../locale', locale, 'zotero-mineru.ftl'), 'utf8');
    const declarations = fluent.match(/^zotero-mineru-menu-reparse-pdf =\r?\n +\.label = (.*)$/gm);
    assert.equal(declarations?.length, 1);
    assert.equal(declarations[0].split('.label = ')[1].trim(), reparseMenu.label);
  }
});

test('English locale uses localized runtime errors, active-task alerts and partial translation titles', async () => {
  const mineruSource = fs.readFileSync(path.join(__dirname, '../mineru.js'), 'utf8');
  const enContext = {
    URL, Headers, AbortController, Uint8Array, setTimeout, clearTimeout,
    Zotero: {
      locale: 'en-US',
      debug() {},
      logError() {},
      Prefs: { get: () => "", set: () => {} }
    }
  };
  vm.createContext(enContext);
  vm.runInContext(mineruSource, enContext);
  const m = enContext.ZoteroMineru;

  // Active task alert in English
  const alerts = [];
  m.showAlert = (_win, title, message) => alerts.push({ title, message });
  m.activeTaskKeys.add('summary:1');
  await m.runTaskBatch('summary', [{ parentItem: { id: 1 } }], null, async () => {});
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].title, 'MinerU Task In Progress');
  assert(!/[\u4e00-\u9fff]/.test(alerts[0].message));

  // Extra JSON reserved field error accurately names summary vs translation
  assert.throws(
    () => m.mergeRequestPayload({}, { model: 'x' }, ['model', 'messages'], 'Summary extra JSON parameters'),
    /Summary extra JSON parameters cannot override reserved fields: model, messages/
  );
  assert.throws(
    () => m.parseOptionalJSONObject('{bad', 'Summary extra JSON parameters'),
    /Summary extra JSON parameters is not valid JSON/
  );

  // Timeout and user-facing error formatting in English
  await assert.rejects(
    m.withTimeout(() => new Promise(() => {}), 10, 'Translation request'),
    error => {
      assert.match(error.message, /^Translation request timed out/);
      const formatted = m.formatUserFacingError(error);
      assert.match(formatted, /Try reducing "Translation Concurrency"/);
      assert(!/[\u4e00-\u9fff]/.test(formatted));
      return true;
    }
  );

  // Long summary non-convergence error in English
  m.callLLMForSummary = async text => text;
  await assert.rejects(
    m.summarizeFullDocument('A'.repeat(61000), {}, 'English'),
    error => /did not shorten/.test(error.message) && !/[\u4e00-\u9fff]/.test(error.message)
  );

  // Partial translation title prefix in English
  let savedTitle = '';
  m.saveDocumentAttachment = async options => { savedTitle = options.title; };
  m.tagResultParent = async () => {};
  await m.saveTranslationAsMarkdownAttachment({
    parentItem: { libraryID: 1 },
    sourceAttachment: { key: 'SRC1', getField: () => 'Paper' },
    translatedText: 'Text',
    language: 'English',
    images: [],
    settings: { outputFormat: 'md' },
    partial: { completed: 1, total: 2 }
  });
  assert(savedTitle.startsWith('[Incomplete 1/2] Translation (English)'), savedTitle);
  assert(!/[\u4e00-\u9fff]/.test(savedTitle));
});
