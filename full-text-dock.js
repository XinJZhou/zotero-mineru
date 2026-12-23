var ZoteroMineruFullTextDock = class {
	constructor(fullText) {
		this.fullText = fullText;
		this.windows = new Map();
	}

	start() {
		this.tabObserver = Zotero.Notifier.registerObserver({
			notify: (action, _type, ids) => {
				if (action === "close") {
					for (let state of this.windows.values()) {
						if (state.reader?.active) this.sync(state);
					}
				} else if (action === "select" || action === "load") {
					for (let state of this.windows.values()) {
						if (ids.includes(state.win.Zotero_Tabs?.selectedID)) this.sync(state);
					}
				}
			},
		}, ["tab"], "mineru-full-text-dock");
		for (let win of Zotero.getMainWindows()) this.addToWindow(win);
	}

	stop() {
		if (this.tabObserver) Zotero.Notifier.unregisterObserver(this.tabObserver);
		for (let win of this.windows.keys()) this.removeFromWindow(win);
	}

	addToWindow(win) {
		if (!win || this.windows.has(win)) return this.windows.get(win);
		let doc = win.document;
		let style = doc.createElementNS(this.fullText.htmlNS, "link");
		style.rel = "stylesheet";
		style.href = this.fullText.plugin.rootURI + "full-text.css";
		doc.documentElement.append(style);
		let state = { win, style, libraries: new Map() };
		this.windows.set(win, state);
		state.onUnload = () => this.removeFromWindow(win);
		win.addEventListener("unload", state.onUnload, { once: true });
		if (doc.getElementById("zotero-reader")) {
			this.attachStandalone(state);
			return state;
		}
		let pane = win.ZoteroPane;
		for (let view of pane?.libraryViews || []) {
			if (view.loaded) this.addLibraryView(win, view);
		}
		let attach = () => {
			// Zotero 8–10 have one library per window. In 11 a reader can exist alone.
			if (pane && !pane.libraryViews) this.addLibraryView(win, pane);
			let reader = doc.getElementById("zotero-context-pane-deck");
			let readerNav = doc.getElementById("zotero-context-pane-sidenav");
			if (!reader || !readerNav) return false;
			if (!state.reader) state.reader = this.attach(reader, readerNav, "reader", state);
			this.sync(state);
			return !!pane?.libraryViews || state.libraries.size > 0;
		};
		if (!attach()) {
			state.observer = new win.MutationObserver(() => {
				if (attach()) state.observer.disconnect();
			});
			state.observer.observe(doc.documentElement, { childList: true, subtree: true });
		}
		return state;
	}

	addLibraryView(win, view) {
		let state = this.windows.get(win);
		if (!state || state.libraries.has(view)) return;
		let lookup = id => view === win.ZoteroPane ? win.document.getElementById(id) : view.getElement(id);
		let deck = lookup("zotero-item-pane-content");
		let nav = lookup("zotero-view-item-sidenav");
		if (!deck || !nav) return;
		let dock = this.attach(deck, nav, "library", state);
		dock.view = view;
		state.libraries.set(view, dock);
		let original = view.itemSelected;
		if (!original) return;
		let wrapped = (...args) => {
			let result = original.apply(view, args);
			try {
				if (dock.active) this.sync(state, [dock]);
			} catch (error) {
				Zotero.logError(error);
			}
			return result;
		};
		view.itemSelected = wrapped;
		dock.restoreSelection = () => {
			if (view.itemSelected === wrapped) view.itemSelected = original;
		};
	}

	removeLibraryView(win, view) {
		let state = this.windows.get(win);
		let dock = state?.libraries.get(view);
		if (!dock) return;
		state.libraries.delete(view);
		this.detach(dock);
	}

	detach(dock) {
		dock.restoreSelection?.();
		this.setActive(dock, false);
		dock.nav.removeEventListener("click", dock.onNativeTab, true);
		dock.nav.removeEventListener("keydown", dock.onNativeTab, true);
		this.fullText.unmount(dock.page);
		dock.page.remove();
		dock.wrapper.remove();
	}

	removeFromWindow(win) {
		let state = this.windows.get(win);
		if (!state) return;
		this.windows.delete(win);
		state.observer?.disconnect();
		win.removeEventListener("unload", state.onUnload);
		for (let dock of [...state.libraries.values(), state.reader, state.standalone]) {
			if (dock) this.detach(dock);
		}
		state.standalone?.host.remove();
		state.style.remove();
	}

	attachStandalone(state) {
		let doc = state.win.document;
		let reader = doc.getElementById("zotero-reader");
		let host = doc.createXULElement("hbox");
		host.className = "mineru-reader-dock";
		let nav = doc.createElementNS(this.fullText.htmlNS, "div");
		nav.className = "mineru-reader-sidenav";
		nav.setAttribute("role", "tablist");
		nav.setAttribute("aria-label", this.fullText.strings.title);
		host.append(nav);
		reader.after(host);
		state.standalone = this.attach(null, nav, "standalone", state);
		this.sync(state);
	}

	attach(deck, nav, kind, state) {
		let doc = state.win.document;
		let host = deck?.parentElement || nav.parentElement;
		let make = name => doc.createElementNS(this.fullText.htmlNS, name);
		let page = make("div");
		page.className = "mineru-full-text-page";
		page.id = "mineru-full-text-page-" + (kind === "library" ? deck.id : kind);
		page.hidden = true;
		page.setAttribute("role", "tabpanel");
		page.setAttribute("aria-label", this.fullText.strings.title);
		(deck || nav).before(page);
		let wrapper = make("div");
		wrapper.className = "pin-wrapper mineru-full-text-tab-wrapper";
		let button = make("button");
		button.type = "button";
		button.className = "btn mineru-full-text-tab";
		button.title = this.fullText.strings.title;
		button.setAttribute("role", "tab");
		button.setAttribute("aria-label", button.title);
		button.setAttribute("aria-selected", "false");
		button.setAttribute("aria-controls", page.id);
		let image = make("img");
		image.src = this.fullText.plugin.getMenuIconURL();
		image.alt = "";
		button.append(image);
		wrapper.append(button);
		let locate = nav.querySelector('[data-action="locate"]')?.parentElement;
		nav.insertBefore(wrapper, locate?.parentElement === nav ? locate : null);
		let dock = { state, kind, host, nav, page, wrapper, button, active: false };
		button.onclick = () => {
			if (dock.active) this.setActive(dock, false);
			else this.show(dock, this.selectedItem(dock));
		};
		dock.onNativeTab = event => {
			if (!dock.active || (event.type === "click" ? event.button !== 0 : !["Enter", " "].includes(event.key))) return;
			if (event.target.closest?.("[data-pane], .inherit-flex")) this.setActive(dock, false);
		};
		nav.addEventListener("click", dock.onNativeTab, true);
		nav.addEventListener("keydown", dock.onNativeTab, true);
		return dock;
	}

	selectedItem(dock) {
		let win = dock.state.win;
		if (dock.kind === "library") {
			let source = dock.view === win.ZoteroPane ? dock.view : dock.view.itemsView;
			let items = source?.getSelectedItems?.() || [];
			return items.length === 1 ? this.fullText.resolveItem(items[0]) : null;
		}
		let tabID = win.Zotero_Tabs?.selectedID;
		let id = dock.kind === "standalone" ? win.reader?.itemID
			: Zotero.Reader?.getByTabID(tabID)?.itemID ?? win.Zotero_Tabs?.getTabInfo?.(tabID)?.data?.itemID;
		let item = id && Zotero.Items.get(id);
		return item?.isPDFAttachment() && !item.deleted ? item : null;
	}

	sync(state, docks = [this.activeLibrary(state), state.reader, state.standalone]) {
		for (let dock of docks.filter(Boolean)) {
			if (dock.kind === "reader" && this.isLibrary(state.win)) continue;
			let item = this.selectedItem(dock);
			dock.wrapper.hidden = dock.kind !== "library" && !item;
			if (!dock.active) continue;
			if (dock.kind !== "library" && !item) this.setActive(dock, false);
			else {
				this.setActive(dock, true);
				let view = this.fullText.views.get(dock.page);
				if (view?.item?.id !== item?.id) this.fullText.showItem(dock.page, item);
			}
		}
	}

	activeLibrary(state) {
		let pane = state.win.ZoteroPane;
		return state.libraries.get(pane?.libraryView || pane);
	}

	isLibrary(win) {
		return win.Zotero_Tabs?.selectedIsLibrary ?? (win.Zotero_Tabs?.selectedType === "library");
	}

	open(win, item) {
		if (!win || !item) return;
		let state = this.addToWindow(win);
		let dock = state?.standalone || (this.isLibrary(win) ? this.activeLibrary(state) : state.reader);
		if (dock) this.show(dock, item);
	}

	show(dock, item) {
		if (dock.kind !== "library" && !item) return;
		let win = dock.state.win;
		if (dock.kind === "library" && win.ZoteroPane.itemPane?.collapsed) win.ZoteroPane.toggleItemPane();
		if (dock.kind === "reader" && win.ZoteroContextPane?.collapsed) win.ZoteroContextPane.collapsed = false;
		this.setActive(dock, true);
		this.fullText.showItem(dock.page, item);
	}

	setActive(dock, active) {
		let wasActive = dock.active;
		dock.active = active;
		dock.host.toggleAttribute("data-mineru-full-text", active);
		dock.page.hidden = !active;
		dock.button.setAttribute("aria-selected", String(active));
		if (active) {
			for (let tab of dock.nav.querySelectorAll('[role="tab"][aria-selected="true"]:not(.mineru-full-text-tab)')) {
				tab.setAttribute("aria-selected", "false");
			}
		} else if (wasActive && dock.nav.isConnected) {
			dock.nav.render?.();
		}
	}
};
