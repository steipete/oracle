import {
  CONVERSATION_TURN_CONTAINER_SELECTOR,
  INPUT_SELECTORS,
  SEND_BUTTON_SELECTORS,
} from "../constants.js";

export const composerControlVisible = `node => {
  if (!(node instanceof HTMLElement)) return false;
  const rect = node.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  for (let current = node; current instanceof HTMLElement; current = current.parentElement) {
    const style = typeof window === 'undefined' ? null : window.getComputedStyle?.(current);
    if (style?.display === 'none' || style?.visibility === 'hidden' || Number.parseFloat(style?.opacity) === 0) return false;
  }
  return true;
}`;

// Resolve from the visible editor, never an unrelated form's send button.
export function buildActiveComposerScopeExpression({ cleanup = false } = {}): string {
  const editorSelectors = [
    'form[data-chatgpt-composer] [contenteditable="true"][role="textbox"]',
    "form[data-chatgpt-composer] #prompt-textarea",
    'form[data-chatgpt-composer] textarea[name="prompt-textarea"]',
    "form #prompt-textarea",
    "#prompt-textarea",
    'textarea[name="prompt-textarea"]',
    ...INPUT_SELECTORS,
  ];
  return `(() => {
    const visible = ${composerControlVisible};
    const prompt = ${JSON.stringify([...new Set(editorSelectors)])}.flatMap(selector => Array.from(document.querySelectorAll(selector))).find(visible);
    if (!prompt) return null;
    const form = prompt.closest('form');
    const linked = Array.from(form?.elements ?? []).filter(node => node instanceof HTMLElement &&
      node.form === form && node.hasAttribute('form'));
    const associatedSelector = selector => selector.replace(/^form /, '');
    const scope = (root, regions = [root], wrappers = []) => {
      const query = selector => {
        const local = regions.flatMap(region => [
          ...(region.matches(selector) ? [region] : []), ...region.querySelectorAll(selector),
        ]).filter(node => !node.hasAttribute('form') || (form && node.form === form));
        // Explicit HTML form ownership also applies outside the form's subtree.
        const associated = linked.filter(node => node.matches(associatedSelector(selector)));
        // Form-associated controls and sibling regions can precede the editor.
        return Array.from(new Set([...local, ...associated])).sort((a, b) =>
          a === b ? 0 : (a.compareDocumentPosition(b) & 2) ? 1 : -1);
      };
      const contains = node => regions.some(region => region.contains(node));
      return { root, owner: form ?? regions[0], query, wrappers, contains };
    };
    const history = ${JSON.stringify(CONVERSATION_TURN_CONTAINER_SELECTOR)} + ',article,[data-message-author-role],[data-turn]';
    const page = history + ',main,[role="main"],nav,aside,[role="navigation"],[data-testid*="project-files"]';
    const insidePage = node => node && node !== document.body && node !== document.documentElement && !node.matches(page);
    const attachmentRegion = '[data-composer-attachments],[data-testid*="attachment"],[data-testid*="chip"],[data-testid*="upload"],[data-testid*="file"],[aria-label^="Remove file" i],[aria-label^="Remove attachment" i],input[type="file"]';
    // An adjacent live region may report unrelated activity. Only explicit
    // progress controls or upload/attachment status belong to the composer.
    const progress = 'progress,[role~="progressbar"],[data-state="uploading"]';
    const statusRegion = progress + ',[data-testid*="progress"],[aria-label*="upload" i],[aria-label*="attachment" i]';
    const toolbar = '[data-testid="composer-footer-actions"],[data-testid="composer-toolbar"]';
    const sendSelectors = ${JSON.stringify(SEND_BUTTON_SELECTORS)};
    const hasSend = node => sendSelectors.some(selector => scope(node).query(selector).length > 0);
    // Only widen an unmarked wrapper across attachment or toolbar siblings.
    // Never use a sibling form, editor or unrelated controls as upload evidence.
    const withSiblings = (root, marked = false) => {
      const boundary = page + ',form,textarea,[contenteditable="true"]';
      const ownsControls = node => [node, ...node.querySelectorAll('[form]')]
        .every(control => !control.hasAttribute('form') || (form && control.form === form));
      const ownRegion = node => !node.matches(boundary) && !node.querySelector(boundary) && ownsControls(node);
      const send = sendSelectors.join(',');
      const linkedSend = sendSelectors.map(associatedSelector).join(',');
      const isToolbar = node => node.matches(toolbar + ',' + send) || node.querySelector(send) ||
        linked.some(control => node.contains(control) && control.matches(linkedSend));
      // Destructive cleanup must never infer ownership from a distant file panel.
      // Keep the established exception for an unmarked form with only attachment siblings.
      if (${cleanup}) {
        if (marked || !form || root !== form || root.getAttribute('data-testid')?.includes('composer')) return scope(root);
        const parent = root.parentElement;
        const legacy = '[data-composer-attachments],[data-testid*="attachment"],[data-testid*="chip"],[data-testid*="upload"],input[type="file"]';
        if (insidePage(parent) && !parent.matches('main,article') &&
            Array.from(parent.children).every(node => node === form || (ownRegion(node) && node.matches(legacy)))) return scope(parent);
        return scope(root);
      }
      const regions = [root];
      const wrappers = [];
      let owner = root;
      let shared = false;
      for (let inner = root; insidePage(inner.parentElement); inner = inner.parentElement) {
        const parent = inner.parentElement;
        if (parent.matches('form')) break;
        const siblings = Array.from(parent.children).filter(node => node !== inner);
        const adjacent = siblings.filter(node => ownRegion(node) && (!marked || isToolbar(node)) &&
          (node.matches(attachmentRegion + ',' + statusRegion) ||
            node.querySelector(attachmentRegion + ',' + statusRegion) || isToolbar(node)));
        shared ||= !siblings.every(ownRegion);
        if (shared) {
          // Keep known files available for cleanup, but never use an ambiguous
          // toolbar as proof that the pre-prompt Send is absent.
          const ambiguousSend = !regions.some(hasSend) && siblings.some(node =>
            [node, ...node.querySelectorAll(send)].some(button => {
              const boundary = button.closest('form,' + page);
              return button.matches(send) && !button.hasAttribute('form') && !(boundary && node.contains(boundary));
            }));
          if (ambiguousSend) return { ...scope(owner, regions, wrappers), ambiguousSend };
          continue;
        }
        // The old unmarked one-form layout uses its immediate parent as
        // the upload container. A self-contained marked form owns its own state.
        if (inner === form && !siblings.length && !form.getAttribute('data-testid')?.includes('composer')) wrappers.push(parent);
        if (adjacent.length) {
          wrappers.push(parent);
          owner = parent;
          if (marked) {
            // A sibling toolbar can own Send, but its other contents are not file evidence.
            for (const node of adjacent) {
              wrappers.push(node, ...node.querySelectorAll('[data-state],[aria-busy="true"],progress,[role~="progressbar"]'));
              const controls = send + ',' + progress;
              regions.push(...[node, ...node.querySelectorAll(controls)].filter(item => item.matches(controls)));
            }
          } else regions.push(...adjacent);
        }
      }
      return scope(owner, regions, wrappers);
    };
    // A composer-input inside the form is just the editor. Its sibling controls
    // belong to the same form, and a marked outer composer may own the toolbar.
    let markedRoot = null;
    let editorRoot = null;
    for (let node = (form ?? prompt).parentElement; insidePage(node); node = node.parentElement) {
      if (node.querySelector(page) || Array.from(node.querySelectorAll('form')).some(other => other !== form)) break;
      const testId = String(node.getAttribute('data-testid') || '').toLowerCase();
      if (!form && /composer-(input|editor)/.test(testId)) editorRoot ??= node;
      if (testId.includes('composer') && !/footer|action|plus|send|input|editor|toolbar/.test(testId) &&
          !node.matches('button')) {
        markedRoot = node;
        if (testId === 'composer' || testId === 'unified-composer') break;
      }
    }
    if (markedRoot) return withSiblings(markedRoot, true);
    if (form) return withSiblings(form);
    // Keep ownership stable when the first file tile appears in a nested row.
    if (editorRoot) return withSiblings(editorRoot);
    let fallback = null;
    for (let node = prompt.parentElement; insidePage(node); node = node.parentElement) {
      if (node.querySelector('form,' + page) || Array.from(node.querySelectorAll('textarea,[contenteditable="true"]'))
        .some(other => other !== prompt && !prompt.contains(other))) break;
      const hasFile = node.querySelector(attachmentRegion + ',[aria-label*="Remove" i]');
      if (hasSend(node)) {
        fallback ??= node;
        if (hasFile) return scope(node);
      }
      if (!${cleanup} && !fallback && hasFile) {
        const child = Array.from(node.children).find(item => item === prompt || item.contains(prompt));
        if (node === prompt.parentElement || (child && withSiblings(child)?.root === node)) fallback = node;
      }
    }
    return fallback && withSiblings(fallback);
  })()`;
}
