export const captured: { url?: string; headers?: any; body?: any } = {};
export const allBodies: any[] = [];
export const allRequests: any[] = [];
let queue: any[] = [];
export function setScripted(s: any) { queue = [s]; }
export function setQueue(list: any[]) { queue = list.slice(); }
export function resetBodies() { allBodies.length = 0; }
export async function requestUrl(opts: any) {
  captured.url = opts.url;
  captured.headers = opts.headers;
  captured.body = opts.body === undefined ? undefined : JSON.parse(opts.body);
  allBodies.push(captured.body);
  allRequests.push(opts);
  const queued = queue.length > 1 ? queue.shift() : queue[0];
  const s = await (typeof queued === 'function' ? queued(opts) : queued);
  if (s instanceof Error) throw s;
  const text = s.text ?? JSON.stringify(s.body);
  return { status: s.status, headers: s.headers || {}, text, arrayBuffer: new ArrayBuffer(0), get json() { return JSON.parse(text); } };
}
export class Vault {}
/** Write-back suites need real classes: the code branches on `instanceof`. */
export class TAbstractFile {
  path = '';
  name = '';
}
export class TFile extends TAbstractFile {
  basename = '';
  extension = 'md';
}
export class TFolder extends TAbstractFile {
  children: TAbstractFile[] = [];
}
/** Enough of the view/modal surface for suites that import UI modules. */
export class ItemView { constructor(_leaf?: unknown) { /* stub */ } }
export class Modal { constructor(_app?: unknown) { /* stub */ } }
export class FuzzySuggestModal<T> extends Modal {
  setPlaceholder(_text: string) { /* stub */ }
  getItems(): T[] { return []; }
}
export class Setting { constructor(_el?: unknown) { /* stub */ } }
export class WorkspaceLeaf {}
export function setIcon(_el: unknown, _icon: string) { /* stub */ }
let appVersion = '1.15.0';
let appLanguage = 'en';
export function setObsidianLocale(version: string, language: string) { appVersion = version; appLanguage = language; }
export function requireApiVersion(version: string) {
  const current = appVersion.split('.').map(Number);
  const required = version.split('.').map(Number);
  for (let index = 0; index < 3; index++) {
    if (current[index] !== required[index]) return current[index] > required[index];
  }
  return true;
}
export function getLanguage() {
  if (!requireApiVersion('1.8.7')) throw new Error('getLanguage is unavailable before Obsidian 1.8.7');
  return appLanguage;
}
export class MarkdownView {}
export class PluginSettingTab {
  app: any;
  containerEl: any;
  constructor(app: any, _plugin: unknown) { this.app = app; }
}
/** Lifecycle surface for tests of the real plugin's modify/debounce wiring. */
export class Plugin {
  app: any;
  constructor(app: any) { this.app = app; }
  registerView() {}
  registerEvent() {}
  addCommand() {}
  addSettingTab() {}
  addRibbonIcon() {}
  addStatusBarItem() { return { setText() {}, setAttr() {} }; }
}
export class Menu {}
export const pendingDebounces = new Map<unknown, () => unknown>();
export function debounce(fn: (...args: any[]) => unknown) {
  return (...args: any[]) => { pendingDebounces.set(fn, () => fn(...args)); };
}
export async function flushDebounces() {
  const pending = [...pendingDebounces.values()];
  pendingDebounces.clear();
  for (const fn of pending) await fn();
}
/** Graph suites pull in cache.ts, which surfaces load-time repairs via Notice. */
export const notices: string[] = [];
export class Notice {
  constructor(message: string) { notices.push(message); }
  /** Batch jobs hold a notice open and rewrite it as they go. */
  setMessage(message: string) { notices.push(message); return this; }
  hide() { /* nothing to tear down here */ }
}
/** The MCP server is desktop-only; suites run as "mobile" unless they opt in. */
export const Platform = { isDesktopApp: false, isMobile: false, isMobileApp: false };
export class FileSystemAdapter {
  constructor(private base = '/vault') {}
  getBasePath() { return this.base; }
  getFullPath(path: string) { return `${this.base}/${path}`; }
}
export class Component { load() { /* stub */ } unload() { /* stub */ } }
export const MarkdownRenderer = { render: async () => undefined };
export async function loadPdfJs(): Promise<unknown> { throw new Error('PDF.js requires Obsidian.'); }
