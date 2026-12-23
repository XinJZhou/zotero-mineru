var ZoteroMineru;

function log(msg) {
	Zotero.debug("Zotero MinerU: " + msg);
}

function ensureAbortController(win) {
	if (typeof AbortController === "undefined") {
		let targetWin = win || (typeof Zotero !== "undefined" && (Zotero.getMainWindow?.() || Zotero.getMainWindows?.()?.[0]))
			|| (typeof Services !== "undefined" && (Services.wm?.getMostRecentWindow?.("navigator:browser") || Services.wm?.getMostRecentWindow?.(null)));
		if (targetWin && targetWin.AbortController) {
			try {
				globalThis.AbortController = targetWin.AbortController;
			} catch (_) {}
		}
	}
}

function loadPluginScript(url, target = globalThis) {
	if (Services.scriptloader.loadSubScriptWithOptions) {
		Services.scriptloader.loadSubScriptWithOptions(url, { target, allowUnsafeURL: true });
	} else {
		Services.scriptloader.loadSubScript(url, target);
	}
}

function install() {
	log("Installed");
}

async function startup({ id, version, rootURI }) {
	log("Starting " + version);
	ensureAbortController();
	
	try {
		let prefPaneCandidates = [
			{
				pluginID: id,
				src: rootURI + "preferences.xhtml",
				scripts: [rootURI + "preferences.js"],
				stylesheets: [rootURI + "preferences.css"],
				label: "MinerU",
				image: rootURI + "icon.svg"
			},
			{
				pluginID: id,
				src: "preferences.xhtml",
				scripts: [rootURI + "preferences.js"],
				stylesheets: [rootURI + "preferences.css"],
				label: "MinerU",
				image: "icon.svg"
			},
			{
				pluginID: id,
				src: "preferences.xhtml",
				label: "MinerU",
				image: "icon.svg"
			}
		];
		let prefRegistered = false;
		for (let options of prefPaneCandidates) {
			try {
				Zotero.PreferencePanes.register(options);
				prefRegistered = true;
				break;
			}
			catch (e) {
				log(`Preference pane registration attempt failed: ${e}`);
			}
		}
		if (!prefRegistered) {
			throw new Error("All preference pane registration attempts failed");
		}
	}
	catch (e) {
		log(`Preference pane registration failed: ${e}`);
		Zotero.logError(e);
	}
	
	loadPluginScript(rootURI + 'mineru.js');
	loadPluginScript(rootURI + 'translation-progress.js');
	ZoteroMineru.translationProgress = ZoteroMineruTranslationProgress;
	loadPluginScript(rootURI + 'full-text-results.js');
	loadPluginScript(rootURI + 'full-text-editor.js');
	loadPluginScript(rootURI + 'full-text-dock.js');
	loadPluginScript(rootURI + 'full-text.js');
	ZoteroMineru.init({ id, version, rootURI });
	ZoteroMineru.addToAllWindows();
	ZoteroMineru.fullText = new ZoteroMineruFullText(ZoteroMineru);
	ZoteroMineru.fullText.start();
	await ZoteroMineru.main();
}

function onMainWindowLoad({ window }) {
	ensureAbortController(window);
	ZoteroMineru.addToWindow(window);
	ZoteroMineru.fullText?.dock.addToWindow(window);
}

function onLibraryViewLoad({ window, libraryView }) {
	ZoteroMineru?.fullText?.dock.addLibraryView(window, libraryView);
}

function onLibraryViewUnload({ window, libraryView }) {
	ZoteroMineru?.fullText?.dock.removeLibraryView(window, libraryView);
}

function onMainWindowUnload({ window }) {
	ZoteroMineru.fullText?.dock.removeFromWindow(window);
	ZoteroMineru.removeFromWindow(window);
}

function shutdown() {
	log("Shutting down");
	ZoteroMineru.fullText?.stop();
	ZoteroMineru.removeFromAllWindows();
	ZoteroMineru = undefined;
}

function uninstall() {
	log("Uninstalled");
}
