const { test } = require('node:test');
const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path').posix;
const vm = require('node:vm');

function fixture() {
  // Recreate the plugin VM on every run, keeping only the simulated profile on disk.
  const files = new Map(), dirs = new Map();
  const io = {
    async makeDirectory(dir) { if (!dirs.has(dir)) dirs.set(dir, Date.now()); },
    async getChildren(dir) {
      return [...dirs.keys(), ...files.keys()].filter(file => path.dirname(file) === dir);
    },
    async stat(dir) { return { type: 'directory', lastModified: dirs.get(dir) }; },
    async readUTF8(file) { return files.get(file); },
    async writeUTF8(file, data, options) {
      assert(dirs.has(path.dirname(file)));
      assert.equal(options.tmpPath, file + '.tmp');
      files.set(file, data);
    },
    async remove(dir, opts) {
      assert.equal(opts.recursive, true);
      assert.match(dir, /^\/profile\/zotero-mineru-translation-progress\/[a-f0-9]{64}$/);
      dirs.delete(dir);
      for (const file of files.keys()) if (path.dirname(file) === dir) files.delete(file);
    }
  };
  const calls = [], saved = [], prompts = [], messages = [], alerts = [];
  const settings = {
    apiBaseURL: 'https://test.invalid?token=private-url', apiKey: 'private-key',
    model: 'example', translateLanguage: 'English', translateChunkSize: 0, translateRetryCount: 1,
    translateRequestParams: { extra: 'private-extra' }
  };
  const source = { key: 'DOC1', libraryID: 1 };
  async function run({ markdown = 'A\n\nB\n\nC', fail, choice = 0, action = 'save', saveError = false } = {}) {
    const context = vm.createContext({
      IOUtils: io, TextEncoder, crypto: webcrypto,
      PathUtils: { profileDir: '/profile', join: path.join, filename: path.basename },
      Services: { prompt: {
        BUTTON_POS_0: 1, BUTTON_POS_1: 256, BUTTON_POS_2: 65536, BUTTON_TITLE_IS_STRING: 127,
        confirmEx(_win, _title, msg) { prompts.push(msg); return choice; }
      } },
      Zotero: {
        debug() {}, logError() {},
        ProgressWindow: class {
          changeHeadline() {} show() {} startCloseTimer() {}
          addDescription(text) { messages.push(text); }
          ItemProgress = class { setText() {} setProgress() {} setError() {} };
        }
      }
    });
    for (const file of ['mineru.js', 'translation-progress.js']) {
      vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context);
    }
    const plugin = context.ZoteroMineru;
    plugin.translationProgress = context.ZoteroMineruTranslationProgress;
    plugin.readSourceMarkdown = async () => ({ markdown, filePath: '/source.md' });
    plugin.showAlert = (_window, _title, msg) => alerts.push(msg);
    plugin.confirmRetryFailedChunks = () => {
      if (action === 'interrupt') throw Error('simulated interruption');
      return action;
    };
    plugin.callLLMForTranslation = async (text, lang, _settings, index, total, draft) => {
      calls.push([text, index, total]);
      if (fail === text) {
        draft('unverified draft');
        throw Object.assign(Error('not accepted'), { retryable: false });
      }
      return lang + ' ' + text;
    };
    plugin.waitForRetry = async () => {};
    plugin.saveTranslationAsMarkdownAttachment = async result => {
      if (saveError) throw Error('disk full');
      saved.push(result);
    };
    const task = { parentItem: { getField: () => 'Title' }, mineruSource: source };
    calls.length = 0;
    await plugin.runTranslateTasks({ tasks: [task], llmSettings: settings });
  }
  return { run, calls, saved, prompts, files, dirs, settings, source, io, messages, alerts };
}

test('partial output resumes after restart, skipping validated sections and preserving bilingual indices', async () => {
  const h = fixture();
  await h.run({ fail: 'B' });
  assert.equal(h.saved[0].partial.completed, 2);
  assert.equal(h.files.size, 2);
  assert.doesNotMatch(JSON.stringify([...h.files]), /private-|unverified draft/);
  Object.assign(h.settings, { outputFormat: 'html', translationMode: 'bilingual', translateConcurrency: 1 });
  await h.run();
  assert.match(h.prompts[0], /2\/3/);
  assert.deepEqual(h.calls, [['B', 2, 3]]);
  assert.equal(h.saved[1].translatedText, 'English A\n\nEnglish B\n\nEnglish C');
  assert.deepEqual(Array.from(h.saved[1].pairs, p => p.translated), ['English A', 'English B', 'English C']);
  assert.equal(h.files.size, 0);
});

test('cancelling keeps progress, starting over skips nothing, explicit discard removes progress', async () => {
  const h = fixture();
  await h.run({ fail: 'A', action: 'interrupt' });
  assert.equal(h.files.size, 2);
  await h.run({ choice: 1 });
  assert.equal(h.calls.length, 0);
  assert.equal(h.saved.length, 0);
  assert.equal(h.files.size, 2);
  await h.run({ choice: 2, fail: 'C', action: 'discard' });
  assert.equal(new Set(h.calls.map(c => c[0])).size, 3);
  assert.equal(h.files.size, 0);
});

test('a failed attachment save keeps every section and can be retried with zero model requests', async () => {
  const h = fixture();
  await h.run({ saveError: true });
  assert.equal(h.files.size, 3);
  assert.match(h.alerts[0], /disk full/);
  await h.run();
  assert.equal(h.calls.length, 0);
  assert.equal(h.saved[0].translatedText, 'English A\n\nEnglish B\n\nEnglish C');
  assert.equal(h.files.size, 0);
});

test('corrupt and swapped sections are retried without losing the other sections', async () => {
  const h = fixture();
  await h.run({ saveError: true });
  const [a, b, c] = [...h.files.keys()].sort();
  h.files.set(a, '{');
  h.files.set(b, h.files.get(c));
  await h.run();
  assert.deepEqual(h.calls.map(call => call[0]).sort(), ['A', 'B']);
  assert.equal(h.saved[0].translatedText, 'English A\n\nEnglish B\n\nEnglish C');
});

test('source and translation settings isolate progress, including when chunks have the same count', async () => {
  for (const change of [
    h => { h.source.key = 'DOC2'; }, h => { h.source.libraryID++; },
    h => { h.settings.translateSemanticReview = true; }, h => { h.settings.translateLanguage = '中文'; },
    h => { h.settings.translateRequestParams.extra = 'new'; }, h => { h.settings.model = 'other'; },
    h => { h.settings.apiBaseURL = 'https://other.invalid'; }, h => { h.settings.translateChunkSize = 1; },
    () => ({ markdown: 'A\n\nB\n\nD' })
  ]) {
    const h = fixture();
    await h.run({ saveError: true });
    await h.run(change(h));
    assert.equal(h.prompts.length, 0);
    assert.equal(h.calls.length, 3);
  }
});

test('progress storage failures never cause paid translation retries or prevent saving', async () => {
  for (const method of ['makeDirectory', 'writeUTF8', 'remove']) {
    const h = fixture();
    h.io[method] = async () => { throw Error('storage unavailable'); };
    await h.run();
    assert.equal(h.calls.length, 3);
    assert.equal(h.saved.length, 1);
    assert.equal(h.messages.filter(s => s.includes('本机翻译进度')).length, 1);
  }
});

test('old progress expires without touching unrelated directories', async () => {
  const h = fixture();
  await h.run({ saveError: true });
  const root = '/profile/zotero-mineru-translation-progress';
  for (const dir of h.dirs.keys()) if (dir !== root) h.dirs.set(dir, 0);
  h.dirs.set(root + '/other', 0);
  await h.run();
  assert.equal(h.calls.length, 3);
  assert(h.dirs.has(root + '/other'));
});
