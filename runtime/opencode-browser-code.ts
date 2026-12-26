/**
 * The closed list of programs that Tessera sends to the browser of OpenCode. Every text is constant:
 * what a check supplies arrives through `input.args`, so no text of a check or a page becomes code.
 * The names after `tools.browser` are the only operations of the browser that Tessera uses.
 */
export const browserCode = {
  /** Say whether a desktop shows this session. It opens nothing. */
  ready: `const { connected } = await tools.browser.tabs.list({});
return { state: { connected: connected !== false } };`,

  /** Open one tab and name it, so that nothing after this has to search for it. */
  open: `const tab = await tools.browser.tabs.open({ url: input.args.address });
return { state: { id: tab.id } };`,

  /** Wait until the tab has loaded its page, because its generation grows until then. */
  settle: `const { met } = await tools.browser.wait({ tabID: input.args.tabID, condition: "load" });
return { state: { met } };`,

  /**
   * Read the own tab. If it is gone, read another tab of the same site, so that the caller can tell
   * a replaced page from a closed one. Only the chosen tab is asked whether it has the focus.
   */
  state: `const { tabs, focusedTabID } = await tools.browser.tabs.list({});
const own = tabs.find((tab) => tab.id === input.args.tabID);
const tab = own ?? tabs.find((other) => other.url.startsWith(input.args.site));
if (tab === undefined) return { state: { tab: null } };
const { id, url, generation } = tab;
if (id !== focusedTabID) return { state: { tab: { id, url, generation, focused: false } } };
const script = "document.visibilityState === 'visible' && document.hasFocus()";
const { value } = await tools.browser.evaluate({ tabID: id, script });
return { state: { tab: { id, url, generation, focused: value === true } } };`,

  /** Read the frame of the candidate directly below the shell, and only while it shows its host. */
  read: `const { frames } = await tools.browser.frames({ tabID: input.args.tabID });
const top = frames.find((frame) => frame.parentID === undefined);
const own = frames.find((frame) => frame.name === "candidate" && frame.parentID === top?.id);
if (own === undefined || !own.url.startsWith(input.args.host)) return { state: { content: null } };
const { content, truncated } = await tools.browser.snapshot({ tabID: input.args.tabID, frameID: own.id, maxChars: 30000 });
return { state: truncated ? { truncated } : { content } };`,

  /** Click one element, unless the tab left the address of the check. */
  click: `const { tabs } = await tools.browser.tabs.list({});
const tab = tabs.find((other) => other.id === input.args.tabID);
if (tab === undefined) return { state: "lost" };
if (tab.url !== input.args.address) return { state: "moved" };
await tools.browser.click({ tabID: tab.id, ref: input.args.ref });
return { state: "sent" };`,

  /** Enter a text into one element, unless the tab left the address of the check. */
  fill: `const { tabs } = await tools.browser.tabs.list({});
const tab = tabs.find((other) => other.id === input.args.tabID);
if (tab === undefined) return { state: "lost" };
if (tab.url !== input.args.address) return { state: "moved" };
await tools.browser.fill({ tabID: tab.id, ref: input.args.ref, text: input.args.text });
return { state: "sent" };`,

  /** Take a picture of the tab and name its files on the host of the service. */
  capture: `const { files } = await tools.browser.screenshot({ tabID: input.args.tabID, format: "png" });
return { state: files.map(({ mime, path }) => ({ mime, path })) };`,

  /** Look for the tabs of one site. More than two tell nothing new. */
  find: `const { tabs, connected } = await tools.browser.tabs.list({});
const own = tabs.filter((tab) => tab.url.startsWith(input.args.site)).slice(0, 2);
return { state: { connected: connected !== false, ids: own.map((tab) => tab.id) } };`,

  /** Close one tab. A missing tab fails with its own word. */
  close: `await tools.browser.tabs.close({ tabID: input.args.tabID });
return { state: "closed" };`,
} as const;
