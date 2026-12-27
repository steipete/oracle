import { randomUUID } from "node:crypto";
import path from "node:path";
import { SEND_BUTTON_SELECTORS } from "../constants.js";
import type { ChromeClient } from "../types.js";
import { buildAttachmentProgressExpression } from "./attachmentProgress.js";
import {
  buildActiveComposerEditorExpression,
  buildActiveComposerRootExpression,
} from "./composerRoot.js";

export interface ImageConversionSnapshot {
  composerId: string;
  controlId?: string;
  visibleRemovalNames: string[];
  uploading: boolean;
  sourceAttributed?: boolean;
  ordinaryOnlyName?: string;
  state: "ready" | "disabled" | "missing";
  invalidated?: boolean;
  history?: ImageConversionSnapshot[];
}

export interface VerifiedImageConversion {
  originalName: string;
  displayedName: string;
  receipt: { composerId: string; controlId: string };
}

/** Parse both current labels and MutationRecord old values identically. */
function buildRemovalNameParserExpression(): string {
  return `(raw, japaneseScope, matchesLiteralName, matchesLiteralOrdinary) => {
    if (typeof raw !== 'string') return null;
    const label = raw.toLowerCase().replace(/\\s+/g, ' ').trim();
    if (/^remove(?: |$)/.test(label)) {
      if (/^remove (?:file|attachment|image|photo)(?: [0-9]+)?$/.test(label)) return '';
      // "image: reference.png" and "file 1: reference.png" are valid literal
      // basenames, not necessarily UI metadata. The active assignment's strict
      // literal/alias matcher takes precedence over a possible noun/index prefix.
      const bare = label.replace(/^remove\\s*/, '');
      if (matchesLiteralName?.(bare) || matchesLiteralOrdinary?.(bare)) return bare;
      // Strip one UI prefix only. The remaining literal filename can itself
      // start with "remove", including after the indexed colon layout.
      const indexedPrefix = label.match(/^remove (?:file|attachment|image|photo)(?: [0-9]+)?:\\s*/);
      return indexedPrefix ? label.slice(indexedPrefix[0].length) : bare;
    }
    if (/ を削除$/.test(label) && japaneseScope) return label.replace(/ を削除$/, '');
    return null;
  }`;
}

/** A scoped filename/preview label containing "remove" is not a removal
 * action. Share the action classification with ordinary per-file evidence. */
export function buildEnglishRemovalEvidenceExpression(): string {
  return `(node, label, scoped, matchesLiteralName, historicalActionable) => {
    const actionable = historicalActionable ?? node.matches('button,[role="button"]');
    // A non-actionable literal filename wrapper is not a removal control.
    // An actionable "Remove reference.webp" can instead be the actual remove
    // command for another file. If it collides with the requested literal
    // "remove reference.webp" alias, the ambiguity must count, never hide it.
    if (matchesLiteralName?.(label) && !(actionable && /^remove(?: |$)/.test(label))) return false;
    if (/^remove (?:file|attachment|image|photo)(?: |$)/.test(label)) return true;
    if (!scoped) return false;
    if (/^remove(?: |$)/.test(label)) return true;
    // Preserve an otherwise opaque, actionable scoped removal label; an
    // unparseable filename-labelled card or wrapper cannot attest a control.
    return actionable && /remove/i.test(label);
  }`;
}

/** Use the same English removal affordances as ordinary per-file evidence,
 * including non-button elements and scoped chip controls. Keep legacy native
 * button names. A scoped but unparseable label is only an opaque generic
 * control: its physical owner must attest it before any named-source proof. */
function buildRemovalControlNameExpression(): string {
  return `(node, raw, target = node, historicalScope) => {
    if (!(node instanceof HTMLElement) || typeof raw !== 'string' || historicalScope?.editor ||
        (!historicalScope?.recordedRemoval && node.closest('textarea,[contenteditable="true"]')) ||
        (!historicalScope?.recordedTargetOutside && target?.closest?.('textarea,[contenteditable="true"]'))) return null;
    const isButton = node.matches('button');
    const actionable = historicalScope?.actionable ?? node.matches('button,[role="button"]');
    const japaneseScope = isButton && Boolean((!historicalScope?.recordedRemoval && node.closest('[data-composer-attachments]')) ||
      (!historicalScope?.recordedTargetOutside && target?.closest?.('[data-composer-attachments]')) || historicalScope?.japanese);
    const label = raw.toLowerCase().replace(/\\s+/g, ' ').trim();
    const matchLiteral = globalThis.__oracleImageConversionObservation?.matchesLiteralName;
    // Exclude literal filename wrappers, but never erase an actionable
    // Remove-prefixed label that could be another file's actual command.
    // A preview button with that ambiguous label is deliberately fail-closed.
    if (matchLiteral?.(label) && !(actionable && /^remove(?: |$)/.test(label))) return null;
    const scoped = Boolean((!historicalScope?.recordedRemoval && node.closest('[data-testid*="chip"],[data-testid*="attachment"],[data-testid*="upload"]')) ||
        (!historicalScope?.recordedTargetOutside && target?.closest?.('[data-testid*="chip"],[data-testid*="attachment"],[data-testid*="upload"]')) || historicalScope?.chip);
    const englishEvidence = (${buildEnglishRemovalEvidenceExpression()})(node, label, scoped, matchLiteral, actionable);
    if (!isButton && !englishEvidence) return null;
    const name = (${buildRemovalNameParserExpression()})(raw, japaneseScope, matchLiteral,
      globalThis.__oracleImageConversionObservation?.matchesLiteralOrdinary);
    return name === null && englishEvidence ? '' : name;
  }`;
}

/** Return physical DOM controls and parsed labels without counting a control twice. */
function buildVisibleRemovalControlsExpression(scope: string): string {
  return `(() => {
    const removalScope = ${scope};
    if (!removalScope) return [];
    const removalControlName = ${buildRemovalControlNameExpression()};
    return Array.from(removalScope.querySelectorAll('[aria-label]')).flatMap(node => {
      if (!(node instanceof HTMLElement) || node.closest('textarea,[contenteditable="true"]')) return [];
      const rect = node.getBoundingClientRect();
      const style = window.getComputedStyle(node);
      if (rect.width <= 0 || rect.height <= 0 || style.display === 'none' || style.visibility === 'hidden') return [];
      const name = removalControlName(node, node.getAttribute('aria-label'));
      return name === null ? [] : [{node, name}];
    });
  })()`;
}

/** Count one physical remove control once irrespective of matching selectors. */
export function buildVisibleRemovalNamesExpression(scope: string): string {
  return `${buildVisibleRemovalControlsExpression(scope)}.map(entry => entry.name)`;
}

/** Scoped DOM identities use a page-local WeakMap, not secure-context crypto. */
function buildImageConversionReadCoreExpression(): string {
  return `(() => {
    const editorNode = ${buildActiveComposerEditorExpression()};
    const resolvedComposer = ${buildActiveComposerRootExpression("editorNode")};
    const observation = globalThis.__oracleImageConversionObservation;
    // A form-free, unlabelled composer is initially resolved using Send.
    // After assignment only, its exact bound physical editor and root may
    // preserve continuity while Send is temporarily unmounted. Never use
    // this fallback to identify a new composer or a replaced editor.
    const boundComposer = observation?.assigned && observation.fallbackComposer && !observation.unavailable && !observation.invalidated &&
      observation.composer?.isConnected && editorNode?.isConnected && observation.editor === editorNode &&
      observation.composer.contains(editorNode) ? observation.composer : null;
    const composerNode = resolvedComposer ?? boundComposer;
    if (!composerNode) return null;
    const rootTestId = String(composerNode.getAttribute('data-testid') || '').toLowerCase();
    const fallbackComposer = !editorNode.closest('form') && !(String(composerNode.tagName || '').toLowerCase() !== 'button' &&
      rootTestId.includes('composer') && !/footer|action|plus|send/.test(rootTestId));
    const identities = globalThis.__oracleImageCompletionIdentities ??= { map:new WeakMap(), next:0 };
    const id = node => {
      if (!identities.map.has(node)) identities.map.set(node, String(++identities.next));
      return identities.map.get(node);
    };
    const controls = ${buildVisibleRemovalControlsExpression("composerNode")};
    const visible = node => {
      if (!(node instanceof HTMLElement)) return false;
      const rect = node.getBoundingClientRect();
      const style = window.getComputedStyle(node);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const send = ${JSON.stringify(SEND_BUTTON_SELECTORS)}
      .flatMap(selector => Array.from(composerNode.querySelectorAll(selector))).find(visible);
    const state = !send ? 'missing' : (
      send.hasAttribute('disabled') || send.getAttribute('aria-disabled') === 'true' ||
      send.getAttribute('data-disabled') === 'true' || window.getComputedStyle(send).pointerEvents === 'none'
        ? 'disabled' : 'ready'
    );
    return {composerNode, editorNode, fallbackComposer, controls, snapshot: {
      composerId: observation?.composer === composerNode && observation.assigned && !observation.unavailable
        ? observation.token : 'untracked:' + id(composerNode),
      controlId: controls.length === 1 ? id(controls[0].node) : undefined,
      visibleRemovalNames: controls.map(entry => entry.name),
      sourceAttributed: observation?.composer === composerNode && observation.assigned && observation.sourceAttributed === true,
      ordinaryOnlyName: observation?.composer === composerNode && observation.assigned ? observation.ordinaryOnlyName ?? undefined : undefined,
      uploading: ${buildAttachmentProgressExpression("composerNode")},
      state,
    }};
  })()`;
}

/** Observe the active composer, including observations retained while the upload helper ran. */
export function buildImageConversionSnapshotExpression(): string {
  return `(() => {
    const observation = globalThis.__oracleImageConversionObservation;
    observation?.sample?.(observation.observer?.takeRecords?.() ?? []);
    const current = ${buildImageConversionReadCoreExpression()};
    if (!current) return null;
    if (observation?.assigned) {
      const history = observation.history.splice(0);
      if (observation.composer !== current.composerNode && observation.control) observation.invalidated = true;
      return {...current.snapshot, history, invalidated: observation.invalidated};
    }
    return current.snapshot;
  })()`;
}

/** Install before assignment; only the existing per-file assignment hook can arm it. */
function buildInstallImageConversionObservationExpression(original: string, token: string): string {
  return `(() => {
    const prior = globalThis.__oracleImageConversionObservation;
    prior?.observer?.disconnect();
    delete globalThis.__oracleImageConversionObservation;
    const read = () => ${buildImageConversionReadCoreExpression()};
    const initial = read();
    if (!initial || initial.controls.length || initial.snapshot.uploading ||
        typeof MutationObserver !== 'function') return null;
    const ordinaryPattern = new RegExp(${JSON.stringify(imageAliasPattern(original, "same")?.source)}, 'iu');
    const webpPattern = new RegExp(${JSON.stringify(imageAliasPattern(original, "webp")?.source)}, 'iu');
    const incompletePattern = new RegExp(${JSON.stringify(incompleteOrdinaryNamePattern(original)?.source)}, 'iu');
    const matchesSpecificOrdinaryOnly = label =>
      (${sourceMatchingOrdinaryOnlyName.toString()})(${JSON.stringify(original)}, label);
    const removalControlName = ${buildRemovalControlNameExpression()};
    const seen = {
      token: ${JSON.stringify(token)}, original: ${JSON.stringify(original)},
      composer: initial.composerNode, editor: initial.editorNode, fallbackComposer: initial.fallbackComposer, control: null, assigned: false, unavailable: false,
      invalidated: false, history: [], signature: null, optimizedName: null,
      sourceProcessingSeen: false, pendingNamedSourceProgress: false, sourceAttributed: false, sourceNameSeen: false,
      ordinaryOnlyName: null, ordinaryReceiptControl: null, matchesOrdinarySource: name => ordinaryPattern.test(name),
      matchesLiteralName: name => ordinaryPattern.test(name) || webpPattern.test(name),
      // Only the parser gets literal incomplete-name recognition. Never use it
      // to hide another removal affordance or prove a converted filename.
      matchesLiteralOrdinary: label =>
        (${sourceMatchingOrdinaryOnlyName.toString()})(${JSON.stringify(original)}, label, true),
      preSourceControl: null, beforeControls: new Set(),
      freshUnlabelled: new WeakSet(), retiredUnlabelled: new WeakSet(),
    };
    // MutationRecord nodes can be detached or hidden by the time the observer
    // runs. Keep physical identity for continuity only; never use structural
    // presence as the visible source/progress/ready proof required to send.
    const controlsIn = (root, target, records = [], historicalScopeFor, recordedRemoval = false, targetChain) => {
      const candidates = new Set([
        ...(root?.matches?.('[aria-label]') ? [root] : []),
        ...Array.from(root?.querySelectorAll?.('[aria-label]') ?? []),
        // An added/removed node may have lost its aria-label before the batch was delivered.
        ...records.filter(record => record.type === 'attributes' && record.attributeName === 'aria-label' &&
          (record.target === root || root?.contains?.(record.target))).map(record => record.target),
      ]);
      return Array.from(candidates).filter(node => {
        const labels = [node.getAttribute('aria-label'), ...records.filter(record =>
          record.type === 'attributes' && record.attributeName === 'aria-label' && record.target === node)
          .map(record => record.oldValue)];
        const historicalScope = historicalScopeFor?.(node, target, recordedRemoval || targetChain ? root : undefined, targetChain);
        return labels.some(label => removalControlName(node, label, target, historicalScope) !== null);
      });
    };
    const structuralHistory = records => {
      const scoped = new Set();
      const detached = [];
      const editorSelector = 'textarea,[contenteditable="true"]';
      // Read each MutationRecord target's ancestry at its own delivery-order
      // position. Replay the concrete added/removed edges backwards from the
      // current DOM so a wrapper later moved into the editor does not erase
      // earlier outside-editor removals (and editor-origin records stay out).
      const targetAncestries = new Map(), replayParents = new Map();
      // A boundary can enter or leave contenteditable without moving in the
      // DOM. The first subsequent attribute mutation's oldValue is its
      // actual value at this record, otherwise use the surviving value.
      const boundaryAttributeChanges = new Map();
      for (let index = 0; index < records.length; index++) {
        const record = records[index];
        if (record.type !== 'attributes' || !['contenteditable','role','aria-label','data-testid','data-composer-attachments'].includes(record.attributeName)) continue;
        const byAttribute = boundaryAttributeChanges.get(record.target) ?? new Map();
        const changes = byAttribute.get(record.attributeName) ?? [];
        changes.push({index, oldValue:record.oldValue});
        byAttribute.set(record.attributeName,changes);
        boundaryAttributeChanges.set(record.target,byAttribute);
      }
      const attributeAt = (node, attribute, index) => {
        const next = boundaryAttributeChanges.get(node)?.get(attribute)?.find(change => change.index > index);
        return next ? next.oldValue : node.getAttribute?.(attribute);
      };
      const editorAt = (node, index) => node.matches?.('textarea') ||
        String(attributeAt(node,'contenteditable',index) ?? '').toLowerCase() === 'true';
      const actionableAt = (node,index) => node.matches?.('button') || attributeAt(node,'role',index) === 'button';
      const recordedChain = target => {
        const chain = [], visited = new Set();
        for (let node = target; node && !visited.has(node);
             node = replayParents.has(node) ? replayParents.get(node) : node.parentElement) {
          visited.add(node); chain.push(node);
          if (node === seen.composer) break;
        }
        return chain;
      };
      // Scope-only changes can briefly make a pre-mounted action recognizable.
      // Capture actual descendant/ancestor relationships at those records,
      // not all descendants of a wrapper after the callback is delivered.
      const scopeNames = ['data-testid','data-composer-attachments'];
      const scopeRecords = records.filter(record => record.type === 'attributes' && scopeNames.includes(record.attributeName));
      const scopeCandidates = new Set();
      if (scopeRecords.length) {
        const collect = root => {
          if (root?.matches?.('[aria-label]')) scopeCandidates.add(root);
          for (const node of Array.from(root?.querySelectorAll?.('[aria-label]') ?? [])) scopeCandidates.add(node);
        };
        collect(seen.composer);
        for (const record of records) {
          if (record.type === 'attributes' && record.attributeName === 'aria-label') scopeCandidates.add(record.target);
          else if (record.type === 'childList')
            for (const root of [...Array.from(record.addedNodes || []), ...Array.from(record.removedNodes || [])]) collect(root);
        }
      }
      const scopeHistory = [];
      for (let index = records.length - 1; index >= 0; index--) {
        const record = records[index];
        const nodes = recordedChain(record.target);
        targetAncestries.set(record, {nodes,index,editor:nodes.some(node => editorAt(node,index))});
        if (record.type === 'attributes' && scopeNames.includes(record.attributeName) &&
            nodes.includes(seen.composer) && !nodes.some(node => editorAt(node,index))) {
          for (const candidate of scopeCandidates) {
            const path = recordedChain(candidate);
            if (path.includes(record.target) && path.includes(seen.composer) && !path.some(node => editorAt(node,index)))
              scopeHistory.push({record,node:candidate,nodes:path,index});
          }
        }
        if (record.type !== 'childList') continue;
        for (const node of Array.from(record.addedNodes || [])) replayParents.set(node, null);
        for (const node of Array.from(record.removedNodes || [])) replayParents.set(node, record.target);
      }
      const recordedOutside = chain => chain?.nodes.includes(seen.composer) && !chain.editor;
      // An earlier record's target may now be inside a subtree that was
      // removed by a later record. Resolve all such scopes before inspecting
      // the controls, never counting records belonging to another composer.
      let changed = true;
      while (changed) {
        changed = false;
        for (const record of records) {
          if (record.type !== 'childList' || scoped.has(record)) continue;
          const chain = targetAncestries.get(record);
          if (chain?.editor) continue;
          // Detached continuation records can still contribute rejection
          // history, but a target in the current editor requires exact prior
          // outside-editor ancestry, never an inferred cross-editor path.
          if (record.target?.closest?.(editorSelector) && !recordedOutside(chain)) continue;
          if (!recordedOutside(chain) &&
              !detached.some(node => node === record.target || node.contains?.(record.target) || chain?.nodes.includes(node))) continue;
          scoped.add(record);
          detached.push(...Array.from(record.removedNodes || []));
          changed = true;
        }
      }
      // Reconstruct the ancestry of childList records exclusively inside the
      // active composer. A control and its inner wrapper can both be detached
      // before observer delivery; current closest() alone loses their original
      // chip scope. Every edge below is an actual scoped parent-child mutation,
      // not a guessed file identity. It is used only for continuity rejection,
      // never to manufacture a visible chip, owner, processing or Send proof.
      const historicalParents = new Map();
      for (const record of scoped) {
        for (const node of [...Array.from(record.addedNodes || []), ...Array.from(record.removedNodes || [])]) {
          if (!historicalParents.has(node)) historicalParents.set(node, new Set());
          historicalParents.get(node).add(record.target);
        }
      }
      const scopeInBatch = node => node === seen.composer || seen.composer.contains(node) ||
        detached.some(root => root === node || root.contains?.(node));
      // A wrapper may remain connected but lose its attachment-specific
      // attributes in this same observer batch. MutationRecord.oldValue is
      // structural continuity metadata for actual, scoped ancestors only.
      // Retain every matching old value: a transient recognized control must
      // not be forgotten merely because the wrapper changed its test ID.
      const oldAttachmentScope = new Map();
      for (const record of records) {
        if (record.type !== 'attributes' || record.oldValue === null ||
            !scopeInBatch(record.target)) continue;
        const chip = record.attributeName === 'data-testid' && /chip|attachment|upload/.test(record.oldValue);
        const japanese = record.attributeName === 'data-composer-attachments';
        if (!chip && !japanese) continue;
        const flags = oldAttachmentScope.get(record.target) ?? {chip:false,japanese:false};
        flags.chip ||= chip;
        flags.japanese ||= japanese;
        oldAttachmentScope.set(record.target, flags);
      }
      const historicalScopeFor = (node, target, removedRoot, targetChain) => {
        const recordedTargetOutside = Boolean(recordedOutside(targetChain));
        const flags = {chip:false,japanese:false,editor:false,recordedRemoval:Boolean(removedRoot) || recordedTargetOutside,recordedTargetOutside,
          actionable:recordedTargetOutside ? actionableAt(node,targetChain.index) : undefined};
        const collectFlags = ancestor => {
          const oldScope = oldAttachmentScope.get(ancestor);
          if (recordedTargetOutside) {
            flags.chip ||= /chip|attachment|upload/.test(attributeAt(ancestor,'data-testid',targetChain.index) ?? '');
            flags.japanese ||= attributeAt(ancestor,'data-composer-attachments',targetChain.index) != null;
          } else {
            flags.chip ||= oldScope?.chip === true || ancestor.matches?.('[data-testid*="chip"],[data-testid*="attachment"],[data-testid*="upload"]') === true;
            flags.japanese ||= oldScope?.japanese === true || ancestor.matches?.('[data-composer-attachments]') === true;
          }
          flags.editor ||= recordedTargetOutside ? editorAt(ancestor,targetChain.index) :
            ancestor.matches?.(editorSelector) === true;
        };
        if (recordedTargetOutside) for (const ancestor of targetChain.nodes) collectFlags(ancestor);
        const pending = recordedTargetOutside ? [node] : [node,target], visited = new Set();
        while (pending.length) {
          const ancestor = pending.pop();
          if (!ancestor || visited.has(ancestor) || !scopeInBatch(ancestor)) continue;
          visited.add(ancestor);
          if (recordedTargetOutside && targetChain.nodes.includes(ancestor)) continue;
          collectFlags(ancestor);
          // The composer root itself may supply the supported attachment
          // scope. Read its flags, then stop: unrelated outer ancestors
          // are not part of this assignment's historical scope.
          if (ancestor === seen.composer) continue;
          // For an actual removedNodes subtree, its current parent may now be
          // the rich-text editor. Follow the recorded removal edge instead.
          // Preserve the editor exclusion when the recorded parent is itself
          // inside the editor; use this ancestry only to reject lost controls.
          if (ancestor === removedRoot) {
            if (!recordedTargetOutside) pending.push(target);
            continue;
          }
          if (ancestor.parentElement && scopeInBatch(ancestor.parentElement)) pending.push(ancestor.parentElement);
          for (const parent of historicalParents.get(ancestor) || []) pending.push(parent);
        }
        return flags;
      };
      const added = new Set(), removed = new Set();
      for (const record of scoped) {
        for (const root of Array.from(record.addedNodes || []))
          for (const node of controlsIn(root, record.target, records, historicalScopeFor, false, targetAncestries.get(record)))
            if (!seen.beforeControls.has(node)) added.add(node);
        for (const root of Array.from(record.removedNodes || []))
          for (const node of controlsIn(root, record.target, records, historicalScopeFor, true, targetAncestries.get(record)))
            if (!seen.beforeControls.has(node)) removed.add(node);
      }
      // A previously mounted, named role-button can transiently gain (then
      // lose) supported chip scope through ancestor attributes alone. Scan
      // those exact scoped mutation targets' descendants as historical
      // physical candidates. Do not manufacture readiness from old scope.
      for (const {record,node,nodes,index} of scopeHistory) {
        if (seen.beforeControls.has(node)) continue;
        const label = attributeAt(node,'aria-label',index);
        const qualified = [true,false].some(before => {
          const value = (ancestor,attribute) => before && ancestor === record.target &&
            attribute === record.attributeName ? record.oldValue : attributeAt(ancestor,attribute,index);
          const flags = {chip:nodes.some(ancestor => /chip|attachment|upload/.test(value(ancestor,'data-testid') ?? '')),
            japanese:nodes.some(ancestor => value(ancestor,'data-composer-attachments') != null),editor:false,
            recordedRemoval:true,recordedTargetOutside:true,actionable:actionableAt(node,index)};
          return removalControlName(node,label,node,flags) !== null;
        });
        if (!qualified) continue;
        added.add(node);
        if (!seen.composer.contains(node) || removalControlName(node,node.getAttribute?.('aria-label')) === null)
          removed.add(node);
      }
      // A pre-existing, initially unlabelled element can become a removal
      // control and lose its label or the actionable role without any childList
      // mutation. Include exact scoped aria-label and role histories in the same physical
      // identity set, including old recognized values. This evidence can
      // only reject ambiguity/continuity loss, not attest upload or readiness.
      const historicalCandidates = new Map();
      for (const record of records) {
        if (record.type !== 'attributes' || !['aria-label','role'].includes(record.attributeName)) continue;
        const chain = targetAncestries.get(record);
        if (!recordedOutside(chain)) continue;
        const node = record.target;
        const history = historicalCandidates.get(node) ?? [];
        history.push({record,chain});
        historicalCandidates.set(node,history);
      }
      for (const [node,history] of historicalCandidates) {
        if (seen.beforeControls.has(node)) continue;
        const currentLabel = seen.composer.contains(node) ? removalControlName(node,node.getAttribute?.('aria-label')) : null;
        const hadLabel = history.some(({record,chain}) => {
          const scope = historicalScopeFor(node,node,undefined,chain);
          if (record.attributeName === 'aria-label') {
            return removalControlName(node,record.oldValue,node,scope) !== null;
          }
          // A role-only action must coexist with its actual label in the same
          // recorded composer scope. Do not combine a future label with a past
          // role. A native button remains actionable independent of role.
          const label = attributeAt(node,'aria-label',chain.index);
          const wasActionable = node.matches?.('button') || record.oldValue === 'button';
          return removalControlName(node,label,node,scope) !== null ||
            (wasActionable && removalControlName(node,label,node,{...scope,actionable:true}) !== null);
        });
        if (currentLabel !== null || hadLabel) added.add(node);
        if (hadLabel && currentLabel === null) removed.add(node);
      }
      return {added, removed, scoped};
    };
    seen.sample = (records = []) => {
      if (!seen.assigned || seen.unavailable || seen.invalidated) return;
      // Removal/re-addition in one observer batch is still a continuity break,
      // even if the same filename is immediately visible again.
      if (seen.control && records.some(record => Array.from(record.removedNodes || [])
          .some(node => node === seen.control || node.contains?.(seen.control)))) {
        seen.invalidated = true;
        return;
      }
      const current = read();
      if (seen.fallbackComposer && records.some(record => Array.from(record.removedNodes || [])
          .some(node => node === seen.editor || node.contains?.(seen.editor)))) {
        if (seen.control) seen.invalidated = true;
        else seen.unavailable = true;
        return;
      }
      if (!current || current.composerNode !== seen.composer ||
          (seen.fallbackComposer && current.editorNode !== seen.editor)) {
        if (seen.control) seen.invalidated = true;
        else seen.unavailable = true;
        return;
      }
      const labelRecords = control => records.filter(record => record.type === 'attributes' &&
        record.attributeName === 'aria-label' && record.target === control);
      let freshlyInitializedControl = null;
      const labelHistory = control => {
        const history = labelRecords(control);
        // A single first null oldValue is absence before initial label creation,
        // not label loss, only for the exact newly mounted control attested below.
        const start = freshlyInitializedControl === control && history[0]?.oldValue === null ? 1 : 0;
        return history.slice(start).map(record => removalControlName(control, record.oldValue));
      };
      if (!seen.control) {
        // Do not bind whichever source happens to survive a coalesced batch.
        // Keep first structurally observed identity even if its card is still
        // hidden; a lost candidate or another physical control is ambiguous.
        const hadPreSourceControl = seen.preSourceControl !== null;
        const {added, removed, scoped} = structuralHistory(records);
        // A fresh action may mount without aria-label and receive its first
        // label in a separate observer delivery. Track only the identities of
        // real scoped mount records (not every pre-existing unlabelled button).
        // This is only eligibility for ignoring its first null oldValue, not
        // attribution, progress, readiness or visibility.
        const potentialActions = root => [
          ...(root?.matches?.('button,[role="button"]') ? [root] : []),
          ...Array.from(root?.querySelectorAll?.('button,[role="button"]') ?? []),
        ];
        for (const record of scoped) {
          for (const root of Array.from(record.removedNodes || [])) {
            for (const action of potentialActions(root)) {
              seen.freshUnlabelled.delete(action);
              seen.retiredUnlabelled.add(action);
            }
          }
          for (const root of Array.from(record.addedNodes || [])) {
            for (const action of potentialActions(root)) {
              if (!seen.retiredUnlabelled.has(action) && action.isConnected &&
                  seen.composer.contains(action) && !action.closest('textarea,[contenteditable="true"]') &&
                  !action.hasAttribute('aria-label') && labelRecords(action).length === 0)
                seen.freshUnlabelled.add(action);
            }
          }
        }
        if (removed.size || added.size > 1 || (seen.preSourceControl &&
            (!seen.preSourceControl.isConnected || !seen.composer.contains(seen.preSourceControl) ||
             (added.size === 1 && !added.has(seen.preSourceControl))))) {
          seen.invalidated = true; return;
        }
        if (!seen.preSourceControl && added.size === 1) seen.preSourceControl = added.values().next().value;
        // Before a source control has been identified, two visible removal
        // affordances make this single-file assignment ambiguous. The surviving
        // control cannot later acquire the original assignment's receipt.
        if (current.controls.length > 1) {
          seen.invalidated = true;
          return;
        }
        // Classify the *first* sole visible removal control. Strict numeric
        // same-extension collision aliases are named sources too. A generic
        // control is only a continuity candidate until its per-file owner
        // attests it. Any other first label (including an optimized-only label)
        // is ambiguous and cannot be replaced by a later, matching source.
        if (current.controls.length === 1) {
          const first = current.controls[0];
          if (seen.beforeControls.has(first.node) ||
              (seen.preSourceControl && seen.preSourceControl !== first.node)) {
            seen.invalidated = true; return;
          }
          // The observer may deliver initial insertion and first aria-label
          // creation together. Permit only the first raw null oldValue after a
          // scoped fresh mount, never a prior recognized control or a later loss.
          if (!hadPreSourceControl && added.has(first.node)) {
            const firstLabelRecord = labelRecords(first.node)[0];
            const mountIndex = records.findIndex(record => scoped.has(record) &&
              Array.from(record.addedNodes || []).some(node => node === first.node || node.contains?.(first.node)));
            const labelIndex = records.indexOf(firstLabelRecord);
            if (firstLabelRecord?.oldValue === null && !seen.retiredUnlabelled.has(first.node) &&
                (seen.freshUnlabelled.has(first.node) || (mountIndex >= 0 && mountIndex < labelIndex)))
              freshlyInitializedControl = first.node;
          }
          // The very first mounted control may already have been relabelled
          // before this observer callback. Classify its earliest recorded name.
          const history = labelHistory(first.node);
          const firstName = history.length ? history[0] : first.name;
          if (firstName === null) { seen.unavailable = true; return; }
          const namedSource = ordinaryPattern.test(firstName);
          const incomplete = !namedSource && firstName !== '' && incompletePattern.test(firstName);
          if (!namedSource && firstName !== '' && !incomplete) { seen.invalidated = true; return; }
          // An incomplete display label is ordinary-evidence-only, never a
          // source name for conversion even if the same card later names itself.
          if (incomplete) seen.ordinaryOnlyName = firstName;
          seen.control = first.node;
          seen.preSourceControl = null;
          seen.beforeControls.clear();
          seen.sourceAttributed = namedSource;
        }
      } else if (current.controls.length !== 1 || current.controls[0].node !== seen.control ||
                 !seen.control.isConnected) {
        seen.invalidated = true;
        return;
      }
      for (const record of records) {
        if (record.type === 'attributes' && record.attributeName === 'aria-label' &&
            seen.freshUnlabelled.has(record.target)) {
          seen.freshUnlabelled.delete(record.target);
          seen.retiredUnlabelled.add(record.target);
        }
      }
      // Continue tracking the label after the Node completion wait returns:
      // a same physical node with a changed/reverted label cannot inherit the receipt.
      if (seen.control) {
        const name = current.controls[0].name;
        // MutationObserver can coalesce synchronous A->B->A relabels. Validate
        // each recorded old value, in order, and the final current label. Do
        // not manufacture an observed processing marker for historical labels.
        const history = labelHistory(seen.control);
        let ordinaryHistory = [...history, name];
        // A continuously bound source may lose its name or display an
        // abbreviated ordinary-only label, before or after first revealing
        // the exact basename. Validate every preceding observed label before
        // latching. Only the existing per-file owner's receipt can make an
        // incomplete display ordinary-ready, never a converted-name receipt.
        if (seen.ordinaryOnlyName === null && seen.optimizedName === null) {
          let named = seen.sourceNameSeen;
          for (let i = 0; i < ordinaryHistory.length; i++) {
            const label = ordinaryHistory[i];
            if (label === null) break;
            if (ordinaryPattern.test(label)) named = true;
            else if (label === '' && !named) continue;
            else if (label === '' || matchesSpecificOrdinaryOnly(label)) {
              // A first abbreviated relabel after either a generic or named
              // card must match its source. Only the initial mounted label
              // can use the broader legacy ordinary evidence path; a rename
              // cannot transfer ownership to an unrelated truncated card.
              seen.ordinaryOnlyName = label;
              ordinaryHistory = ordinaryHistory.slice(i);
              break;
            } else break;
          }
        }
        if (seen.ordinaryOnlyName !== null) {
          // Keep this source physically bound, but let the established ordinary
          // per-file receipt/readiness path decide its unchanged incomplete UI.
          for (const label of ordinaryHistory) {
            if (label === seen.ordinaryOnlyName || (label !== null && ordinaryPattern.test(label))) continue;
            // The owner can keep its ordinary-only latch through a later
            // source-matching abbreviation. Track the current supported
            // label, not a permanently frozen display string. A generic
            // reversion or unrelated abbreviation does not qualify.
            if (label !== null && matchesSpecificOrdinaryOnly(label)) seen.ordinaryOnlyName = label;
            else { seen.invalidated = true; return; }
          }
        } else {
          if (history.length) {
            let named = seen.sourceNameSeen;
            let optimized = seen.optimizedName;
            for (const label of [...history, name]) {
              if (label === null) { seen.invalidated = true; return; }
              if (optimized !== null) {
                if (label !== optimized) { seen.invalidated = true; return; }
              } else if (webpPattern.test(label)) {
                if (!seen.sourceAttributed || !named || !seen.sourceProcessingSeen) { seen.invalidated = true; return; }
                optimized = label;
              } else if (label === '' && !named) {
                // An unlabelled candidate can become a named source once.
              } else if (ordinaryPattern.test(label)) {
                named = true;
              } else { seen.invalidated = true; return; }
            }
          }
          if (seen.optimizedName !== null) {
            if (name !== seen.optimizedName) { seen.invalidated = true; return; }
          } else if (webpPattern.test(name)) {
            if (!seen.sourceAttributed || !seen.sourceNameSeen || !seen.sourceProcessingSeen) {
              seen.invalidated = true; return;
            }
            seen.optimizedName = name;
          } else if (name === '' && !seen.sourceNameSeen) {
            // The attributed card may still have a generic removal label. This
            // is not a filename or proof of named source processing.
          } else if (!ordinaryPattern.test(name)) {
            seen.invalidated = true; return;
          } else {
            seen.sourceNameSeen = true;
            if (current.snapshot.uploading) seen.pendingNamedSourceProgress = true;
            // The named processing sample belongs to the continuously bound
            // physical control, even if the ordinary per-file receipt is
            // delivered just after progress ends. Promote only once the owner
            // has confirmed that exact control, while it is still named.
            if (seen.sourceAttributed && seen.pendingNamedSourceProgress) seen.sourceProcessingSeen = true;
          }
          // A same-extension label, even when idle, does not itself establish
          // ordinary completion. The wait loop will return via its normal matcher
          // when readiness is established; until then it may legitimately optimize.
        }
      }
      // Keep only distinct observations. The bound fails closed instead of
      // silently dropping a section of the sequence.
      const sample = {...current.snapshot, sourceAttributed:seen.sourceAttributed, ordinaryOnlyName:seen.ordinaryOnlyName ?? undefined};
      const signature = JSON.stringify(sample);
      if (signature !== seen.signature) {
        seen.signature = signature;
        if (seen.history.length >= 128) { seen.invalidated = Boolean(seen.control); seen.unavailable = true; return; }
        seen.history.push(sample);
      }
    };
    seen.mark = (name, assignmentId) => {
      if (name !== seen.original || seen.assigned || seen.unavailable) {
        if (seen.control) seen.invalidated = true;
        seen.unavailable = true;
        return;
      }
      const current = read();
      if (!current || current.composerNode !== seen.composer || (seen.fallbackComposer && current.editorNode !== seen.editor) ||
          current.controls.length || current.snapshot.uploading) {
        seen.unavailable = true;
        return;
      }
      // The assignment hook runs before the file-input dispatch. Hidden
      // pre-existing controls are never evidence for this new assignment.
      seen.observer?.takeRecords?.();
      seen.beforeControls = new Set(controlsIn(current.composerNode, current.composerNode));
      seen.assigned = true;
      seen.assignmentId = assignmentId;
      seen.sample();
    };
    seen.confirmControl = (assignmentId, composerNode, control) => {
      // This hook is called only by the existing per-file evidence owner after
      // its unique new control has been confirmed, using the same assignment ID.
      if (!seen.assigned || seen.unavailable || seen.invalidated ||
          seen.assignmentId !== assignmentId || seen.composer !== composerNode) return;
      seen.sample(seen.observer?.takeRecords?.() ?? []);
      if (seen.invalidated || seen.unavailable) return;
      // This hook only supplies identity for a previously unnamed candidate.
      // A fully observed named source (including fast WebP optimization)
      // does not need, and must not depend on, late ordinary confirmation.
      if (seen.sourceAttributed || seen.ordinaryOnlyName !== null) {
        if (seen.control !== control) seen.invalidated = true;
        else seen.ordinaryReceiptControl = control;
        return;
      }
      if (!seen.control) {
        // The owner has attributed a physical card that this observer cannot
        // identify (for example, a removal control without a supported label).
        // Preserve ordinary readiness, but this assignment cannot earn a
        // conversion receipt from some later, differently observed card.
        seen.unavailable = true;
        return;
      }
      const current = read();
      if (!current || current.composerNode !== seen.composer || current.controls.length !== 1 ||
          current.controls[0].node !== control || seen.control !== control || !control.isConnected ||
          !(current.controls[0].name === '' || ordinaryPattern.test(current.controls[0].name))) {
        seen.invalidated = true; return;
      }
      seen.ordinaryReceiptControl = control;
      seen.sourceAttributed = true;
      seen.sample();
    };
    seen.observer = new MutationObserver(records => {
      if (records.some(record => seen.composer.contains(record.target) ||
          Array.from(record.removedNodes || []).some(node => node === seen.composer || node.contains?.(seen.composer) ||
             (seen.control && (node === seen.control || node.contains?.(seen.control)))))) seen.sample(records);
    });
    seen.observer.observe(document.documentElement, {subtree:true, childList:true, attributes:true, attributeOldValue:true, characterData:true});
    globalThis.__oracleImageConversionObservation = seen;
    return {...initial.snapshot, composerId:seen.token};
  })()`;
}

// The local attachment pipeline passes platform-native path.basename values.
// In particular, a POSIX basename can contain a literal backslash. Baseline
// identification and the assignment hook must normalize exactly the same name.
function normalizeSourceBasename(name: string): string {
  return path.basename(name).toLowerCase().replace(/\s+/g, " ").trim();
}

export function buildMarkImageConversionAssignmentExpression(
  name: string,
  assignmentId: string,
): string {
  const normalized = normalizeSourceBasename(name);
  return `globalThis.__oracleImageConversionObservation?.mark?.(${JSON.stringify(normalized)}, ${JSON.stringify(assignmentId)})`;
}

export function buildConfirmImageConversionControlExpression(
  assignmentId: string,
  composerExpression: string,
  controlExpression: string,
): string {
  return `globalThis.__oracleImageConversionObservation?.confirmControl?.(${JSON.stringify(assignmentId)}, ${composerExpression}, ${controlExpression})`;
}

export function buildClearImageConversionObservationExpression(): string {
  return `(() => { globalThis.__oracleImageConversionObservation?.observer?.disconnect(); delete globalThis.__oracleImageConversionObservation; })()`;
}

/** Validate the same physical assignment control and exact name at dispatch. */
export function buildVerifiedImageReceiptExpression(
  composerExpression: string,
  expectedExpression: string,
): string {
  return `(() => {
    const expectedReceipt = ${expectedExpression};
    const rootNode = ${composerExpression};
    const seen = globalThis.__oracleImageConversionObservation;
    seen?.sample?.(seen.observer?.takeRecords?.() ?? []);
    if (!expectedReceipt?.receipt || !seen?.assigned || !seen.assignmentId || seen.unavailable || seen.invalidated ||
        seen.ordinaryOnlyName != null || !seen.sourceAttributed || !seen.sourceNameSeen || !seen.sourceProcessingSeen || seen.token !== expectedReceipt.receipt.composerId || seen.composer !== rootNode || !seen.control?.isConnected ||
        seen.optimizedName !== expectedReceipt.name) return false;
    const controls = ${buildVisibleRemovalControlsExpression("rootNode")};
    const controlId = globalThis.__oracleImageCompletionIdentities?.map.get(seen.control);
    return controls.length === 1 && controls[0].node === seen.control && controlId === expectedReceipt.receipt.controlId &&
      controls[0].name === expectedReceipt.name && !${buildAttachmentProgressExpression("rootNode")};
  })()`;
}

/** An incomplete display name may use ordinary owner evidence, never conversion. */
function incompleteOrdinaryNamePattern(original: string): RegExp | undefined {
  const match = original.match(/^(.+)\.(jpe?g|png)$/iu);
  if (!match || !match[1] || !match[2]) return undefined;
  const stem = match[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const suffix = "(?:\\s*\\([0-9]+(?:-[0-9]+)*\\))?";
  const ellipsis = "(?:…|⋯|\\.{3,})";
  // Accept a literal source stem without its extension, a display label with
  // no visible extension, an explicitly truncated same-extension label, or an
  // ordinary UI noun prefix without a colon. Noun-prefixed labels are not
  // named-source proof: ordinary ownership of the unchanged control is required.
  // A visible different extension, and optimized-only WebP, stay outside this path.
  const noun = "(?:file|attachment|image|photo)(?: [0-9]+)? ";
  return new RegExp(
    `^(?:${noun}${stem}${suffix}\\.${match[2]}|${stem}${suffix}|(?!.*${ellipsis}webp$)(?!.*\\.[a-z0-9]+$).+|.*${ellipsis}.*\\.?${match[2]})$`,
    "iu",
  );
}

/**
 * A later ordinary-only relabel must specifically describe the original image,
 * not just be an arbitrary extensionless display name. Self-contained so both
 * the renderer expression and Node tracker use the exact same predicate.
 */
function sourceMatchingOrdinaryOnlyName(
  original: string,
  candidate: string,
  literalOnly = false,
): boolean {
  const match = original.match(/^(.+)\.(jpe?g|png)$/iu);
  if (!match || !match[1] || !match[2] || !candidate) return false;
  const stem = match[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const collision = "(?:\\s*\\([0-9]+(?:-[0-9]+)*\\))?";
  const noun = "(?:file|attachment|image|photo)(?: [0-9]+)? ";
  const direct = new RegExp(
    literalOnly
      ? `^${stem}${collision}$`
      : `^(?:${stem}${collision}|${noun}${stem}${collision}(?:\\.${match[2]})?)$`,
    "iu",
  );
  if (direct.test(candidate)) return true;
  // For a visibly truncated name, both retained pieces must fit the source
  // (including a shown strict numeric collision suffix, if present).
  const variants = [candidate];
  if (!literalOnly)
    variants.push(candidate.replace(/^(?:file|attachment|image|photo)(?: [0-9]+)? /iu, ""));
  return variants.some((value) => {
    const truncated = value.match(/^(.*?)(?:…|⋯|\.{3,})(.*?)$/u);
    if (!truncated || /…|⋯|\.{3,}/u.test(truncated[2])) return false;
    const prefix = truncated[1];
    const suffix = truncated[2];
    // The provider may truncate either the full filename or just the
    // extensionless stem. These are ordinary-owner-only, never WebP aliases.
    const literalStem = match[1];
    const shownExtensionLength = match[2].length + 1;
    const sourceNames = [
      { name: original, insertedSuffixLength: 0, extensionLength: shownExtensionLength },
      { name: literalStem, insertedSuffixLength: 0, extensionLength: 0 },
    ];
    const renamed = suffix.match(/(\s*\([0-9]+(?:-[0-9]+)*\))(?:\.(jpe?g|png))?$/iu);
    if (renamed && (!renamed[2] || renamed[2].toLowerCase() === match[2].toLowerCase())) {
      const extension = renamed[2] ? "." + match[2] : "";
      sourceNames.push({
        name: literalStem + renamed[1] + extension,
        insertedSuffixLength: renamed[1].length,
        extensionLength: extension.length,
      });
    }
    // The complete strict numeric collision suffix can also precede the
    // marker, with none or part of the source's original extension visible.
    const prefixAlias = prefix.match(/(\s*\([0-9]+(?:-[0-9]+)*\))(?:\.[a-z0-9]*)?$/iu);
    if (prefixAlias) {
      sourceNames.push(
        {
          name: literalStem + prefixAlias[1] + "." + match[2],
          insertedSuffixLength: prefixAlias[1].length,
          extensionLength: shownExtensionLength,
        },
        {
          name: literalStem + prefixAlias[1],
          insertedSuffixLength: prefixAlias[1].length,
          extensionLength: 0,
        },
      );
    }
    return sourceNames.some(
      ({ name, insertedSuffixLength, extensionLength }) =>
        name.startsWith(prefix) &&
        name.endsWith(suffix) &&
        prefix.length + suffix.length < name.length &&
        // A leading abbreviation must retain part of the original stem,
        // not merely an extension or a synthetic numeric collision suffix.
        (prefix.length > 0 || suffix.length > extensionLength + insertedSuffixLength),
    );
  });
}

/** Retain an already-confirmed per-file owner only through continuously
 * observed ordinary aliases or ordinary-only relabels of the same control. */
export function buildRetainedOrdinaryOwnerExpression(
  composerExpression: string,
  controlExpression: string,
  assignmentIdExpression: string,
): string {
  return `(() => {
    const seen = globalThis.__oracleImageConversionObservation;
    if (!seen?.assigned || seen.unavailable || seen.invalidated ||
        seen.assignmentId !== ${assignmentIdExpression} ||
        seen.composer !== ${composerExpression} ||
        seen.control !== ${controlExpression} || seen.ordinaryReceiptControl !== seen.control ||
        !seen.control?.isConnected) return false;
    seen.sample?.(seen.observer?.takeRecords?.() ?? []);
    if (seen.unavailable || seen.invalidated || seen.optimizedName != null) return false;
    const root = ${composerExpression};
    const controls = ${buildVisibleRemovalControlsExpression("root")};
    if (controls.length !== 1 || controls[0].node !== seen.control) return false;
    const name = controls[0].name;
    // Do not destroy the original owner receipt during a supported numeric
    // same-extension collision alias, before a later ordinary-only downgrade.
    return ((seen.sourceNameSeen === true || seen.ordinaryOnlyName != null) &&
        seen.matchesOrdinarySource?.(name) === true) ||
      (seen.ordinaryOnlyName != null && name === seen.ordinaryOnlyName);
  })()`;
}

/** Preserve ordinary owner readiness for a bound incomplete label, not a conversion. */
export function buildIncompleteOrdinaryReceiptGuardExpression(
  composerExpression: string,
  uploadEvidenceExpression: string,
): string {
  return `(() => {
    const seen = globalThis.__oracleImageConversionObservation;
    seen?.sample?.(seen.observer?.takeRecords?.() ?? []);
    if (!seen || seen.ordinaryOnlyName == null) return true;
    const root = ${composerExpression};
    const evidence = ${uploadEvidenceExpression};
    if (!seen.assigned || seen.unavailable || seen.invalidated || seen.composer !== root || !seen.control?.isConnected) return false;
    const controls = ${buildVisibleRemovalControlsExpression("root")};
    if (controls.length !== 1 || controls[0].node !== seen.control) return false;
    const name = controls[0].name;
    if (name === seen.ordinaryOnlyName) return seen.ordinaryReceiptControl === seen.control && evidence.length === 1 && evidence[0] === true;
    return seen.matchesOrdinarySource?.(name) === true;
  })()`;
}

function imageAliasPattern(original: string, outputExtension: "same" | "webp"): RegExp | undefined {
  const match = original.match(/^(.+)\.(jpe?g|png)$/iu);
  if (!match || !match[1] || !match[2]) return undefined;
  const stem = match[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const extension = outputExtension === "same" ? match[2] : "webp";
  // Only literal stems and provider collision suffixes qualify. This narrow
  // matcher does not replace the existing ordinary attachment-name matcher.
  return new RegExp(`^${stem}(?:\\s*\\([0-9]+(?:-[0-9]+)*\\))?\\.${extension}$`, "iu");
}

function imageAliasOf(original: string, candidate: string, extension: "same" | "webp"): boolean {
  return imageAliasPattern(original, extension)?.test(candidate) === true;
}

export function singleOptimizableImage(names: string[]): string | undefined {
  if (names.length !== 1) return undefined;
  const name = normalizeSourceBasename(names[0]);
  return name && /^.+\.(?:jpe?g|png)$/iu.test(name) ? name : undefined;
}

// Start only after cleanup and before setting the native file input. This
// prevents an already-mounted preview from being attributed to a new upload.
export async function captureImageConversionBaseline(
  runtime: ChromeClient["Runtime"],
  names: string[],
): Promise<string | undefined> {
  const original = singleOptimizableImage(names);
  if (!original) return undefined;
  const result = await runtime.evaluate({
    expression: buildInstallImageConversionObservationExpression(original, randomUUID()),
    returnByValue: true,
  });
  const value = result.result?.value as ImageConversionSnapshot | null | undefined;
  if (value?.composerId && value.uploading === false && value.visibleRemovalNames?.length === 0) {
    return value.composerId;
  }
  return undefined;
}

/**
 * Only a continuously observed sole source image in one composer can earn a
 * converted-name receipt. An optimized name seen alone is not a receipt.
 */
export class ImageConversionTracker {
  private phase: "unarmed" | "source" | "optimized" | "invalidated" = "unarmed";
  private displayedName: string | undefined;
  private readySince: number | undefined;
  private controlId: string | undefined;
  private sourceProcessingSeen = false;
  private pendingNamedSourceProgress = false;
  private sourceAttributed = false;
  private sourceNameSeen = false;
  private ordinaryOnlyName: string | undefined;

  constructor(
    private readonly originalName: string,
    private readonly baselineId: string | undefined,
  ) {}

  observe(
    snapshot: ImageConversionSnapshot | null | undefined,
    now: number,
  ): { wait: boolean; verified?: VerifiedImageConversion; requireOrdinaryReceipt?: boolean } {
    if (this.phase === "invalidated" || snapshot?.invalidated) {
      this.phase = "invalidated";
      return { wait: true };
    }
    const names = snapshot?.visibleRemovalNames ?? [];
    const name = names.length === 1 ? names[0] : undefined;
    // The Send button may unmount while the same image control and composer
    // remain continuously present. This affects readiness, not identity.
    const sameComposer = Boolean(this.baselineId && snapshot?.composerId === this.baselineId);

    if (this.phase === "unarmed") {
      if (sameComposer && names.length > 1) {
        this.phase = "invalidated";
        return { wait: true };
      }
      if (sameComposer && name !== undefined) {
        // The first strict same-extension alias binds just like the exact
        // original. A generic card still needs the existing owner's receipt;
        // an unexpected first label cannot be replaced by a later source.
        const namedSource = imageAliasOf(this.originalName, name, "same");
        const incomplete =
          !namedSource &&
          name !== "" &&
          incompleteOrdinaryNamePattern(this.originalName)?.test(name);
        if (!snapshot?.controlId || (!namedSource && name !== "" && !incomplete)) {
          this.phase = "invalidated";
          return { wait: true };
        }
        this.phase = "source";
        this.displayedName = name;
        this.controlId = snapshot.controlId;
        this.ordinaryOnlyName = snapshot.ordinaryOnlyName ?? (incomplete ? name : undefined);
        this.sourceAttributed =
          this.ordinaryOnlyName === undefined &&
          (namedSource || snapshot.sourceAttributed === true);
        this.sourceNameSeen = namedSource;
        this.pendingNamedSourceProgress = this.sourceNameSeen && snapshot.uploading;
        this.sourceProcessingSeen = this.sourceAttributed && this.pendingNamedSourceProgress;
        return { wait: snapshot.uploading, requireOrdinaryReceipt: this.ordinaryOnlyName === name };
      }
      // A WebP seen without its original processing chip is not a receipt.
      // Do not let a later same-named upload re-arm this assignment.
      if (names.some((candidate) => imageAliasOf(this.originalName, candidate, "webp"))) {
        this.phase = "invalidated";
        return { wait: true };
      }
      // Leave all other pre-existing ordinary attachment readiness behavior intact.
      return { wait: false };
    }

    // The baseline can attest to one continuous source only. Once continuity
    // breaks, a replacement (even with the exact original name) cannot re-arm it.
    const invalidate = () => {
      this.phase = "invalidated";
      this.displayedName = undefined;
      this.readySince = undefined;
      return { wait: true };
    };
    if (!snapshot || !sameComposer || name === undefined || snapshot.controlId !== this.controlId)
      return invalidate();

    if (this.phase === "source") {
      if (this.ordinaryOnlyName === undefined && snapshot.ordinaryOnlyName !== undefined) {
        if (
          snapshot.ordinaryOnlyName !== "" &&
          !sourceMatchingOrdinaryOnlyName(this.originalName, snapshot.ordinaryOnlyName)
        )
          return invalidate();
        this.ordinaryOnlyName = snapshot.ordinaryOnlyName;
      }
      if (
        this.ordinaryOnlyName === undefined &&
        name !== "" &&
        !imageAliasOf(this.originalName, name, "same") &&
        sourceMatchingOrdinaryOnlyName(this.originalName, name)
      ) {
        this.ordinaryOnlyName = name;
      }
      // A named source that becomes generic is ordinary-owner-only on this
      // continuously observed control. Empty string is a real permanent latch.
      if (this.ordinaryOnlyName === undefined && this.sourceNameSeen && name === "") {
        this.ordinaryOnlyName = "";
      }
      if (this.ordinaryOnlyName !== undefined) {
        if (name !== this.ordinaryOnlyName && !imageAliasOf(this.originalName, name, "same")) {
          if (!sourceMatchingOrdinaryOnlyName(this.originalName, name)) return invalidate();
          this.ordinaryOnlyName = name;
        }
        return { wait: snapshot.uploading, requireOrdinaryReceipt: name === this.ordinaryOnlyName };
      }
      this.sourceAttributed ||= snapshot.sourceAttributed === true;
      if (name === "" && !this.sourceNameSeen) return { wait: snapshot.uploading };
      if (imageAliasOf(this.originalName, name, "same")) {
        this.sourceNameSeen = true;
        this.pendingNamedSourceProgress ||= snapshot.uploading;
        this.sourceProcessingSeen ||= this.sourceAttributed && this.pendingNamedSourceProgress;
        // Delegate ordinary same-extension completion (and progress changes)
        // to the established readiness matcher. A brief idle label is not
        // completion and must not seal out a later observed WebP conversion.
        return { wait: snapshot.uploading };
      }
      if (
        !this.sourceAttributed ||
        !this.sourceNameSeen ||
        !this.sourceProcessingSeen ||
        !imageAliasOf(this.originalName, name, "webp")
      )
        return invalidate();
      this.phase = "optimized";
      this.displayedName = name;
    }
    if (this.phase !== "optimized" || name !== this.displayedName) return invalidate();
    if (snapshot.uploading || snapshot.state !== "ready") {
      this.readySince = undefined;
      return { wait: true };
    }
    this.readySince ??= now;
    if (now - this.readySince > 1500) {
      return {
        wait: false,
        verified: {
          originalName: this.originalName,
          displayedName: name,
          receipt: { composerId: snapshot.composerId, controlId: this.controlId! },
        },
      };
    }
    return { wait: true };
  }
}
