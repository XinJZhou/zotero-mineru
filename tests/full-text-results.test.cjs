const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function fixture() {
	const files = new Map();
	const items = new Map();
	const library = { editable: true, filesEditable: true };
	const context = vm.createContext({
		Zotero: {
			Items: {
				get: id => items.get(id),
				getByLibraryAndKey: (id, key) => [...items.values()].find(item => item.libraryID === id && item.key === key)
			},
			Libraries: { get: () => library },
			Utilities: { randomString: () => 'test' },
			Notifier: { trigger: async () => {} },
			DB: { executeTransaction: async run => run() },
			debug() {},
			logError() {}
		},
		PathUtils: { join: path.posix.join, parent: path.posix.dirname },
		IOUtils: {
			readUTF8: async name => {
				if (!files.has(name)) throw Error('Missing file');
				return files.get(name);
			},
			writeUTF8: async (name, text) => files.set(name, text),
			makeDirectory: async () => {},
			write: async (name, contents) => {
				assert(!files.has(name));
				files.set(name, contents);
			},
			remove: async name => files.delete(name)
		},
		TextDecoder
	});
	for (const name of ['mineru.js', 'full-text-results.js', 'full-text-editor.js']) {
		vm.runInContext(fs.readFileSync(path.join(__dirname, '..', name), 'utf8'), context);
	}
	const plugin = context.ZoteroMineru;
	const results = new context.ZoteroMineruFullTextResults(plugin, { conflict: 'Edit conflict', restoreError: 'Rollback failed' });
	const makeItem = (id, type, tags = []) => {
		let item = {
			id, key: `KEY${id}`, libraryID: 1, attachmentContentType: type === 'md' ? 'text/markdown' : '',
			isRegularItem: () => type === 'article',
			isAttachment: () => type === 'md' || type === 'pdf',
			isPDFAttachment: () => type === 'pdf',
			isNote: () => type === 'note',
			getTags: () => tags.map(tag => ({ tag })),
			getFilePath: () => `/files/${id}.${type}`,
			getNote() { return this.note; },
			setNote(value) { this.note = value; },
			save: async () => {},
			reload: async () => {}
		};
		items.set(id, item);
		return item;
	};
	return { files, library, plugin, results, makeItem, context };
}

test('the full-text page follows the exact PDF and labels legacy parent-level results', () => {
	const { results, makeItem } = fixture();
	const parent = makeItem(1, 'article');
	const pdfA = makeItem(2, 'pdf');
	const pdfB = makeItem(3, 'pdf');
	const parseA = makeItem(4, 'md', ['#MinerU-Parse', '#MinerU-SourcePDF:KEY2']);
	const parseB = makeItem(5, 'md', ['#MinerU-Parse', '#MinerU-SourcePDF:KEY3']);
	const summary = makeItem(6, 'note', ['#MinerU-Summary', '#MinerU-DerivedFrom:KEY4']);
	const translation = makeItem(7, 'md', ['#MinerU-Translation']);
	const trashed = makeItem(8, 'md', ['#MinerU-Parse', '#MinerU-SourcePDF:KEY2']);
	trashed.deleted = true;
	for (const child of [pdfA, pdfB, parseA, parseB, summary, translation, trashed]) child.parentItemID = parent.id;
	parent.getAttachments = () => [2, 3, 4, 5, 7, 8];
	parent.getNotes = () => [6];
	assert.equal(results.getResults(pdfA).parse.item, parseA);
	assert.equal(results.getResults(pdfA).summary.item, summary);
	assert.equal(results.getResults(pdfB).parse.item, parseB);
	assert.equal(results.getResults(parent, pdfA.id).parse.item, parseA);
	assert.equal(results.getResults(pdfB).summary.item, undefined);
	assert.equal(results.getResults(pdfB).translate.item, translation);
	assert.equal(results.getResults(pdfB).translate.parentOnly, true);
});

test('note conversion follows the selected PDF, respects explicit parses and keeps standalone support', () => {
	const { plugin, makeItem } = fixture();
	const parent = makeItem(1, 'article');
	const a = makeItem(2, 'pdf'), b = makeItem(3, 'pdf'), unmatched = makeItem(4, 'pdf');
	const first = makeItem(5, 'md', ['#MinerU-Parse', '#MinerU-SourcePDF:KEY2']);
	const second = makeItem(6, 'md', ['#MinerU-Parse', '#MinerU-SourcePDF:KEY3']);
	const newer = makeItem(7, 'md', ['#MinerU-Parse', '#MinerU-SourcePDF:KEY3']);
	const standalone = makeItem(8, 'md', ['#MinerU-Parse']);
	const children = [a, b, unmatched, first, second, newer];
	for (const child of children) child.parentItemID = parent.id;
	parent.getAttachments = () => children.map(child => child.id);
	parent.getNotes = () => [];
	const sources = (...items) => Array.from(plugin.collectMarkdownToNoteTasks(items), t => t.sourceAttachment.id);
	assert.deepEqual(sources(parent, b), [7]);
	assert.deepEqual(sources(parent, a, second), [6]);
	assert.deepEqual(sources(unmatched), []);
	assert.deepEqual(sources(standalone, standalone), [8]);
	makeItem(9, 'note', ['#MinerU-Parse', '#MinerU-DerivedFrom:KEY6']);
	parent.getNotes = () => [9];
	assert.deepEqual(sources(b), []);
	assert.deepEqual(sources(newer), [7]);
	assert.deepEqual(sources(a), [5]);
	assert.deepEqual(sources(parent), [5]);
	makeItem(10, 'note', ['#MinerU-Parse']);
	parent.getNotes = () => [10];
	assert.deepEqual(sources(a), []);
});

test('bilingual export encodes each referenced image once and folder export skips encoding', () => {
	const { plugin } = fixture();
	let encodes = 0;
	plugin.bytesToBase64 = bytes => { encodes++; return Buffer.from(bytes).toString('base64'); };
	const images = Array.from({ length: 21 }, (_, i) => ({
		marker: 'zotero-mineru-image://img-' + (i + 1), bytes: Uint8Array.of(i), mimeType: 'image/png', fileName: 'fig.png'
	}));
	const pairs = Array.from({ length: 50 }, (_, i) => {
		const text = '![](' + images[i % 20].marker + ')';
		return { id: String(i), source: text, translated: text };
	});
	const markdown = pairs.map(p => p.translated).join('\n\n') + '\n\n`![](' + images[20].marker + ')`';
	const options = { title: 'Images', markdown, images, pairs, format: 'html', keepMarkdown: true };
	const folder = plugin.prepareDocumentAttachment(options);
	assert.equal(folder.fileMap.size, 20);
	assert.equal(encodes, 0);
	const inline = plugin.prepareDocumentAttachment({ ...options, imageMode: 'inline' });
	assert.equal(encodes, 20);
	assert.equal(inline.companionMarkdown, folder.companionMarkdown);
	const metadata = plugin.readDocumentMetadata(inline.content);
	assert.ok(metadata.markdown.includes('`![](' + images[20].marker + ')`'));
	for (const [i, pair] of metadata.pairs.entries()) {
		assert.equal(pair.source, '![](data:image/png;base64,' + Buffer.from([i % 20]).toString('base64') + ')');
		assert.equal(pair.translated, pair.source);
	}
});

test('HTML save rolls back its companion if the main write fails and detects stale edits', async () => {
	const { files, library, results, makeItem, context } = fixture();
	const item = makeItem(2, 'md');
	const main = '/files/main.html';
	const companion = '/files/mineru-source.md';
	item.getFilePath = () => main;
	files.set(main, 'before html');
	files.set(companion, 'before markdown');
	const state = { dom: {}, path: main, stored: 'before html', title: 'Example', markdownPath: companion, markdown: 'before markdown' };
	const write = context.IOUtils.writeUTF8;
	context.IOUtils.writeUTF8 = async (name, text) => {
		if (name === main) throw Error('Disk full');
		await write(name, text);
	};
	await assert.rejects(results.saveDocument(item, 'parse', state, 'my draft'), /Disk full/);
	assert.equal(files.get(companion), state.markdown);
	assert.equal(files.get(main), state.stored);

	context.IOUtils.writeUTF8 = write;
	files.set(main, 'another window');
	await assert.rejects(results.saveDocument(item, 'parse', state, 'my draft'), /Edit conflict/);
	assert.equal(files.get(companion), state.markdown);
	assert.equal(files.get(main), 'another window');

	files.set(main, state.stored);
	library.filesEditable = false;
	await assert.rejects(results.saveDocument(item, 'parse', state, 'my draft'), /Edit conflict/);
	library.filesEditable = true;
	await results.saveDocument(item, 'parse', state, 'my draft');
	assert.equal(files.get(companion), 'my draft');
	assert.match(files.get(main), /<p>my draft<\/p>/);
});

test('the existing note is updated only if its saved content still matches the draft snapshot', async () => {
	const { results, makeItem } = fixture();
	const note = makeItem(3, 'note');
	note.note = 'current';
	await assert.rejects(results.saveNote(note, 'old snapshot', 'edited'), /Edit conflict/);
	assert.equal(note.note, 'current');
	await results.saveNote(note, 'current', 'edited');
	assert.equal(note.note, 'edited');
});

test('bilingual exports keep editable pairs and the stored text for an unfinished section', () => {
	const { plugin } = fixture();
	const pairs = [
		{ id: 'block-1', source: 'Source A', translated: 'Translation A' },
		{ id: 'block-2', source: 'Source B', translated: '**Untranslated**', output: '> Untranslated\n\nSource B' }
	];
	const markdown = pairs.map(pair => pair.output ?? pair.translated).join('\n\n');
	const { content } = plugin.prepareDocumentAttachment({ format: 'html', imageMode: 'inline', title: 'Example', markdown, pairs });
	const data = JSON.parse(content.match(/id="mineru-source">([^<]*)<\/script>/)[1]);
	assert.deepEqual(data, { markdown, pairs });
	assert.match(content, /<p>Source B<\/p><\/div><div><p><strong>Untranslated<\/strong><\/p>/);
});

test('manual regeneration reads current parsed text and never replaces a complete result with a partial run', async () => {
	const { context, plugin, makeItem } = fixture();
	context.Zotero.ProgressWindow = class {
		changeHeadline() {}
		show() {}
		addDescription() {}
		startCloseTimer() {}
		ItemProgress = class {
			setProgress() {}
			setError() {}
		};
	};
	const source = makeItem(2, 'md');
	const parent = makeItem(1, 'article');
	parent.getField = () => 'Example';
	plugin.readSourceMarkdown = async () => ({ filePath: source.getFilePath(), markdown: 'Manually corrected source' });
	plugin.inlineStoredImagesInMarkdownAttachment = async ({ markdownText }) => ({ markdownText, embeddedImages: [] });
	plugin.showAlert = () => {};
	let completed = false;
	plugin.translateChunksWithConcurrency = async ({ chunks }) => {
		assert.equal(chunks[0], 'Manually corrected source');
		return completed
			? { successes: new Map([[0, 'New validated translation']]), failures: [] }
			: { successes: new Map(), failures: [{ chunkIndex: 0, error: Error('Invalid translation') }] };
	};
	plugin.confirmRetryFailedChunks = (_window, options) => {
		assert.equal(options.allowPartial, false);
		return 'save';
	};
	const writes = [];
	const tasks = [{
		parentItem: parent, mineruSource: source,
		saveResult: async result => writes.push(result.translatedText)
	}];
	await plugin.runTranslateTasks({ window: null, tasks, llmSettings: {} });
	assert.deepEqual(writes, []);
	completed = true;
	await plugin.runTranslateTasks({ window: null, tasks, llmSettings: {} });
	assert.deepEqual(writes, ['New validated translation']);
});

test('a visual edit writes Markdown while preserving the raw syntax of untouched blocks', () => {
	const { context, plugin } = fixture();
	const editor = new context.ZoteroMineruFullTextEditor({ body: {} }, plugin, {}, () => {});
	const text = data => ({ nodeType: 3, data });
	const tag = (name, children, dataset = {}) => ({ localName: name, nodeType: 1, childNodes: children, dataset });
	const bold = tag('b', [text('Revised [example]')]);
	const formula = tag('span', [], { mineruMath: '$x^2$' });
	const changed = tag('div', [tag('p', [bold, text(' with '), formula])], { mineruBlock: '0' });
	changed.innerHTML = 'changed';
	const untouched = tag('div', [], { mineruBlock: '1' });
	untouched.innerHTML = 'rendered code';
	const markdown = editor.markdown({
		element: { childNodes: [changed, untouched], innerHTML: 'updated' },
		blocks: [
			{ before: '', text: 'Original', html: 'original' },
			{ before: '\n\n\n', text: '~~~text\nOriginal **literal**\n~~~', html: 'rendered code' }
		],
		markdown: 'Original\n\n\n~~~text\nOriginal **literal**\n~~~\n',
		suffix: '\n',
		html: 'initial'
	});
	assert.equal(markdown, '**Revised &#91;example&#93;** with $x^2$\n\n\n~~~text\nOriginal **literal**\n~~~\n');
	assert.match(plugin.renderInlineMarkdown('&#91;example&#93;'), /^&#91;example&#93;$/);
});

test('inline Markdown renderer and editor serializer preserve emphasis, strikethrough and link URLs', () => {
	const { context, plugin } = fixture();
	const rendered = plugin.renderInlineMarkdown(
		'See *et al.*, (_note_), **a *b* c**, ***both***, ~~old~~, foo_bar_baz, and [**bold** *italic*](https://example.test/a_b/__init__).'
	);
	assert(rendered.includes('<em>et al.</em>'));
	assert(rendered.includes('(<em>note</em>)'));
	assert(rendered.includes('<strong>a <em>b</em> c</strong>'));
	assert(rendered.includes('<strong><em>both</em></strong>'));
	assert(rendered.includes('<s>old</s>'));
	assert(rendered.includes('foo_bar_baz'));
	assert(rendered.includes('<a href="https://example.test/a_b/__init__"><strong>bold</strong> <em>italic</em></a>'));

	const editor = new context.ZoteroMineruFullTextEditor({ body: {} }, plugin, {}, () => {});
	const text = data => ({ nodeType: 3, data });
	const tag = (name, children) => {
		const node = { localName: name, nodeType: 1, childNodes: children, dataset: {} };
		for (let i = 0; i < children.length; i++) {
			children[i].previousSibling = children[i - 1] || null;
			children[i].nextSibling = children[i + 1] || null;
		}
		return node;
	};
	const block = tag('p', [
		tag('em', [text('et al.')]),
		text(' '),
		tag('s', [text('old')]),
		text(' '),
		tag('strong', [tag('em', [text('both')])]),
		text(' '),
		tag('strong', [text(' spaced ')]),
		text(' '),
		tag('b', [text('line1'), tag('br', []), text('line2')]),
		text(' '),
		tag('b', [text('left')]),
		tag('b', [text('right')]),
		text(' ~~literal~~ ~10%')
	]);
	const serialized = editor.blocksToMarkdown([block]);
	assert.equal(serialized, '*et al.* ~~old~~ ***both***  **spaced**  <b>line1\nline2</b> <b>left</b><b>right</b> &#126;&#126;literal&#126;&#126; ~10%');
	assert(plugin.renderInlineMarkdown('&#126;&#126;literal&#126;&#126; ~10%').includes('&#126;&#126;literal&#126;&#126; ~10%'));
	assert(!plugin.renderInlineMarkdown('&#126;&#126;literal&#126;&#126;').includes('<s>'));
});

test('retranslating a Markdown attachment removes orphaned images only after commit', async () => {
	const { files, results, makeItem, context } = fixture();
	const parent = makeItem(1, 'article');
	const source = makeItem(2, 'md', ['#MinerU-Parse']);
	const translation = makeItem(3, 'md', ['#MinerU-Translation-Partial']);
	const tags = new Set(['#MinerU-Translation-Partial']);
	translation.getTags = () => [...tags].map(tag => ({ tag }));
	translation.addTag = tag => tags.add(tag);
	translation.removeTag = tag => tags.delete(tag);
	parent.addTag = () => {};
	const mainPath = '/files/3/translation.md';
	const oldImagePath = '/files/3/images/image-1.png';
	const untouchedPath = '/files/3/images/custom-keep.png';
	translation.getFilePath = () => mainPath;
	const oldContent = 'Old text ![fig](images/image-1.png)';
	files.set(mainPath, oldContent);
	files.set(oldImagePath, new Uint8Array([1, 2]));
	files.set(untouchedPath, new Uint8Array([9]));
	const state = { path: mainPath, stored: oldContent, title: 'Translation' };
	const newImage = {
		marker: 'zotero-mineru-image://img-1', mimeType: 'image/png', fileName: 'fig.png',
		bytes: new Uint8Array([3, 4, 5])
	};

	// Failed transaction keeps the old image and removes newly written images.
	translation.save = async () => { throw Error('DB locked'); };
	await assert.rejects(results.replaceTranslation(translation, state, {
		parentItem: parent, sourceAttachment: source,
		translatedText: 'New text ![fig](zotero-mineru-image://img-1)',
		images: [newImage], settings: { outputFormat: 'md' }
	}), /DB locked/);
	assert.equal(files.get(mainPath), oldContent);
	assert.equal(files.has(oldImagePath), true);
	assert.equal([...files.keys()].filter(name => name.startsWith('/files/3/images/')).length, 2);

	// Successful replacement deletes the old orphaned image and retains unrelated files.
	translation.save = async () => {};
	await results.replaceTranslation(translation, state, {
		parentItem: parent, sourceAttachment: source,
		translatedText: 'New text ![fig](zotero-mineru-image://img-1)',
		images: [newImage], settings: { outputFormat: 'md' }
	});
	assert.equal(files.has(oldImagePath), false);
	assert.equal(files.has(untouchedPath), true);
	const remainingImages = [...files.keys()].filter(name => name.startsWith('/files/3/images/') && name !== untouchedPath);
	assert.equal(remainingImages.length, 1);
	assert(files.get(mainPath).includes('images/' + path.posix.basename(remainingImages[0])));
	assert(tags.has('#MinerU-Translation'));
	assert(!tags.has('#MinerU-Translation-Partial'));
});

test('Markdown preview renders local figures without reading image bytes or encoding Base64', async () => {
	const { results, context } = fixture();
	let imageReads = 0;
	context.IOUtils.read = async () => {
		imageReads++;
		throw Error('preview must not read local images into Base64');
	};
	const html = await results.preview({
		path: '/files/doc.md',
		markdown: '# Title\n\n![Figure](images/image-1.png)\n\n<img src="images/image-2.jpg" alt="Second">'
	});
	assert.equal(imageReads, 0);
	assert(html.includes('<img src="images/image-1.png" alt="Figure">'));
	assert(html.includes('<img src="images/image-2.jpg" alt="">'));
	assert(!html.includes('base64'));

	// Relative paths inside the attachment directory fall back cleanly without reading disk; traversal is dropped.
	const fallbackHTML = await results.preview({
		path: '/files/doc.md',
		markdown: '![Local](./images/sub/fig.png) ![Blocked](../../secret.png)'
	});
	assert.equal(imageReads, 0);
	assert(fallbackHTML.includes('<img src="./images/sub/fig.png" alt="Local" />'));
	assert(!fallbackHTML.includes('secret.png'));
	assert(!fallbackHTML.includes('base64'));
});

test('a heading applied to a tracked editor block survives serialization', () => {
	const { context, plugin } = fixture();
	const editor = new context.ZoteroMineruFullTextEditor({ body: {} }, plugin, {}, () => {});
	const heading = {
		nodeType: 1, localName: 'h2', dataset: { mineruBlock: '0' }, innerHTML: 'Revised',
		childNodes: [{ nodeType: 3, data: 'Revised' }]
	};
	assert.equal(editor.markdown({
		element: { childNodes: [heading], innerHTML: '<h2>Revised</h2>' },
		blocks: [{ text: 'Revised', before: '', html: 'Revised' }],
		markdown: 'Revised', suffix: '', html: '<div>Revised</div>'
	}), '## Revised');
});
