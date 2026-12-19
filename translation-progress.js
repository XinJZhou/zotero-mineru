// Each completed section has its own atomic write. Parallel requests never overwrite
// one another, and a crash can leave at most the in-flight sections to retranslate.
var ZoteroMineruTranslationProgress = class {
	static async digest(value) {
		let subtle = globalThis.crypto?.subtle || Zotero.getMainWindow().crypto.subtle;
		let bytes = new TextEncoder().encode(JSON.stringify(value));
		let hash = await subtle.digest("SHA-256", bytes);
		return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
	}

	static async open({ source, markdown, chunks, language, settings }) {
		// Bump the schema when the translation protocol or validation rules change.
		// Output layout and worker count do not affect the text sent to the model.
		let id = await this.digest([
			1, source.libraryID, source.key, markdown, chunks, language,
			settings.apiBaseURL, settings.model, settings.translateChunkSize ?? 20000,
			settings.translateSemanticReview === true, settings.translateRequestParams || {}
		]);
		let root = PathUtils.join(PathUtils.profileDir, "zotero-mineru-translation-progress");
		await IOUtils.makeDirectory(root, { createAncestors: true });
		if (!this.cleanup) this.cleanup = this.removeExpired(root).catch(error => Zotero.logError(error));
		await this.cleanup;
		let store = new this(id, PathUtils.join(root, id));
		await IOUtils.makeDirectory(store.dir, { createAncestors: true });
		return store;
	}

	static async removeExpired(root) {
		let cutoff = Date.now() - 14 * 86400000;
		for (let dir of await IOUtils.getChildren(root)) {
			if (!/^[a-f0-9]{64}$/.test(PathUtils.filename(dir))) continue;
			let info = await IOUtils.stat(dir);
			if (info.type === "directory" && info.lastModified < cutoff) {
				await IOUtils.remove(dir, { recursive: true });
			}
		}
	}

	constructor(id, dir) {
		this.id = id;
		this.dir = dir;
	}

	async restore(parts) {
		let restored = 0;
		for (let path of await IOUtils.getChildren(this.dir)) {
			let match = /^(0|[1-9]\d*)\.json$/.exec(PathUtils.filename(path));
			if (!match || Number(match[1]) >= parts.length) continue;
			let index = Number(match[1]);
			try {
				let { text, checksum } = JSON.parse(await IOUtils.readUTF8(path));
				if (typeof text !== "string" || !text.trim()) continue;
				if (checksum !== await this.constructor.digest([this.id, index, text])) continue;
				parts[index] = text;
				restored++;
			} catch (_) {
				// Ignore a damaged section without logging any of the translated text.
			}
		}
		return restored;
	}

	async save(index, text) {
		if (typeof text !== "string" || !text.trim()) return;
		let checksum = await this.constructor.digest([this.id, index, text]);
		let path = PathUtils.join(this.dir, index + ".json");
		await IOUtils.writeUTF8(path, JSON.stringify({ text, checksum }), { tmpPath: path + ".tmp" });
	}

	async clear() {
		await IOUtils.remove(this.dir, { recursive: true });
	}

	async reset() {
		await this.clear();
		await IOUtils.makeDirectory(this.dir, { createAncestors: true });
	}
};
