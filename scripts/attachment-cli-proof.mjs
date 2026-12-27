#!/usr/bin/env node
// Actual built CLI, local and remote Chrome; all pages and attachments are synthetic.
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { Launcher } from "chrome-launcher";
import CDP from "chrome-remote-interface";

const repo = fileURLToPath(new URL("..", import.meta.url));
const option = (name) => {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
};
const baseline = option("--baseline-cli");
const captures = option("--captures");
const root = await fs.mkdtemp(path.join(os.homedir(), "oracle-attachment-cli-"));
const chromePath = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
].find((p) => p && existsSync(p));
assert.ok(chromePath, "Chrome/Chromium is required");
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const observations = new Map();
const files = ["first.png", "second.png"];
const literalImageCases = new Set(
  process.platform === "win32"
    ? []
    : [
        "image-literal-image-ordinary",
        "image-literal-image-stem-ordinary",
        "image-literal-image-truncated-ordinary",
        "image-literal-image-stemtruncated-ordinary",
        "image-literal-image-stemtruncated-webp",
        "image-literal-image-truncated-webp",
        "image-literal-image-stem-webp",
        "image-literal-file-ordinary",
        "image-literal-image-webp",
        "image-literal-image-collision",
        "image-literal-image-ui-colon-webp",
        "image-literal-image-stripped-webp",
        "image-literal-backslash-ordinary",
        "image-literal-backslash-webp",
        "image-literal-backslash-collision",
        "image-literal-backslash-stripped-webp",
        "image-literal-remove-ui-colon-ordinary",
        "image-literal-remove-ui-colon-webp",
        "image-literal-remove-ui-colon-collision",
        "image-literal-remove-ui-colon-stripped-webp",
        "image-literal-wrapper-ui-colon-ordinary",
        "image-literal-wrapper-ui-colon-webp",
        "image-literal-wrapper-ui-colon-ambiguous",
        "image-literal-action-alias-ui-colon-webp",
        "image-literal-action-alias-ui-colon-extra-webp",
      ],
);
const literalImageFile = (mode) =>
  mode.includes("-action-alias-")
    ? "remove first.png"
    : mode.includes("-wrapper-")
      ? "do-not-remove-bg.png"
      : mode.includes("-remove-")
        ? "removebg.png"
        : mode.includes("-backslash-")
          ? "camera\\first.png"
          : mode.includes("-file-")
            ? "file 1: first.png"
            : "image: first.png";
const imageCases = new Set([
  "image-fast-webp",
  "image-send-remount",
  "image-fallback-send-remount-ordinary",
  "image-fallback-send-remount-webp",
  "image-fallback-send-remount-replacement",
  "image-fallback-send-remount-editor-gap",
  "image-progress-restart",
  "image-pre-source-ambiguity",
  "image-pre-source-attribute-ambiguity",
  "image-pre-source-role-transient",
  "image-pre-source-role-editor",
  "image-pre-source-role-outside",
  "image-pre-source-role-nonchip",
  "image-pre-source-attribute-editor-entry",
  "image-pre-source-attribute-editor-exit",
  "image-pre-source-attribute-outside",
  "image-pre-source-attribute-unrecognized",
  "image-pre-source-scope-ambiguity",
  "image-pre-source-scope-editor-entry",
  "image-pre-source-scope-editor-exit",
  "image-pre-source-scope-outside",
  "image-pre-source-scope-unrecognized",
  "image-idle-source-gap",
  "image-idle-source-success",
  "image-generic-source-noun-ordinary",
  "image-generic-source-truncated-ordinary",
  "image-generic-source-owned-truncated-wrong",
  "image-generic-source-owned-truncated-valid",
  "image-generic-source-noun-webp",
  "image-generic-source-truncated-named-webp",
  "image-generic-source-noun-replacement-webp",
  "image-generic-source-noun-batched-ordinary",
  "image-generic-source-noun-reversion-webp",
  "image-generic-source-gap",
  "image-generic-source-success",
  "image-generic-source-ordinary",
  "image-generic-source-no-name",
  "image-named-generic-ordinary",
  "image-named-generic-batched-ordinary",
  "image-named-generic-webp",
  "image-named-generic-named-webp",
  "image-named-generic-replacement-webp",
  "image-named-abbrev-truncated-ordinary",
  "image-named-abbrev-stem-ordinary",
  "image-named-abbrev-noun-ordinary",
  "image-named-abbrev-collision-prefix-ordinary",
  "image-named-abbrev-collision-prefix-partial-extension",
  "image-named-abbrev-collision-prefix-webp",
  "image-named-abbrev-collision-prefix-wrong",
  "image-named-abbrev-leading-ordinary",
  "image-named-abbrev-leading-alias",
  "image-named-abbrev-leading-webp",
  "image-named-abbrev-leading-wrong",
  "image-named-abbrev-leading-extension-only",
  "image-named-abbrev-noun-ordinary-stem",
  "image-named-abbrev-noun-ordinary-stem-alias",
  "image-named-abbrev-noun-stem-webp",
  "image-named-abbrev-noun-batched-ordinary",
  "image-named-abbrev-truncated-webp",
  "image-named-abbrev-noun-named-webp",
  "image-named-abbrev-truncated-replacement-webp",
  "image-generic-progress-late-owner-webp",
  "image-generic-progress-late-owner-replacement-webp",
  "image-retained-owner-abbrev-ordinary",
  "image-retained-owner-generic-ordinary",
  "image-retained-owner-abbrev-webp",
  "image-retained-owner-abbrev-replacement-webp",
  "image-retained-owner-abbrev-restored-webp",
  "image-retained-alias-abbrev-ordinary",
  "image-retained-alias-generic-ordinary",
  "image-retained-alias-ordinary",
  "image-retained-alias-webp",
  "image-retained-alias-abbrev-webp",
  "image-retained-alias-wrong-abbrev",
  "image-retained-alias-replacement-abbrev",
  "image-ordinary-sequence-noun",
  "image-ordinary-sequence-batched",
  "image-ordinary-sequence-truncated",
  "image-ordinary-sequence-collision-noun",
  "image-ordinary-sequence-ellipsis",
  "image-ordinary-sequence-wrong-stem",
  "image-ordinary-sequence-wrong-extension",
  "image-ordinary-sequence-generic",
  "image-ordinary-sequence-webp",
  "image-ordinary-sequence-replacement",
  "image-first-named-unrelated-truncated",
  "image-first-named-unrelated-stem",
  "image-first-named-valid-truncated",
  "image-initial-abbrev-chain-exact",
  "image-initial-abbrev-chain-alias",
  "image-initial-abbrev-chain-webp",
  "image-initial-abbrev-chain-replacement",
  "image-first-label-alias-gap",
  "image-first-label-alias-success",
  "image-first-label-alias-ordinary",
  "image-first-label-unknown-gap",
  "image-first-label-unobservable-gap",
  "image-first-label-unobservable-ordinary",
  "image-batch-optimized-aba",
  "image-batch-source-aba",
  "image-batch-compatible-alias",
  "image-batch-first-unknown",
  "image-pre-source-same-batch-replacement",
  "image-pre-source-same-batch-ambiguity",
  "image-pre-source-editor-reparent",
  "image-pre-source-editor-wrapper-reparent",
  "image-pre-source-editor-attribute-entry",
  "image-pre-source-editor-attribute-exit",
  "image-pre-source-hidden-replacement",
  "image-pre-source-hidden-same",
  "image-pre-source-existing-hidden",
  "image-pre-source-outside-batch",
  "image-noun-attachment-ordinary",
  "image-noun-file-ordinary",
  "image-noun-attachment-webp",
  "image-label-init-webp",
  "image-label-init-delayed-webp",
  "image-label-init-delayed-loss-webp",
  "image-label-init-delayed-reinsert-webp",
  "image-label-init-loss-webp",
  "image-label-bound-loss-webp",
  "image-supported-extra-role",
  "image-supported-extra-named",
  "image-supported-transient-role",
  "image-supported-role-cleared-detachment",
  "image-supported-role-gained-detachment",
  "image-supported-nested-detachment",
  "image-supported-root-scope-detachment",
  "image-supported-root-scope-cleared-detachment",
  "image-supported-root-scope-same",
  "image-supported-nested-deep-detachment",
  "image-supported-nested-nonchip",
  "image-supported-nested-foreign",
  "image-supported-nested-same",
  "image-supported-scope-attribute-cleared",
  "image-supported-scope-attribute-changed",
  "image-supported-scope-attribute-japanese",
  "image-supported-scope-attribute-continuous",
  "image-supported-scope-attribute-foreign",
  "image-supported-scope-attribute-nonchip",
  "image-supported-outside-role",
  "image-supported-named-source",
  "image-incomplete-truncated-ordinary",
  "image-incomplete-stem-ordinary",
  "image-incomplete-named-ordinary",
  "image-incomplete-direct-webp",
  "image-incomplete-replacement-webp",
  "image-incomplete-named-webp",
  "image-delayed-webp",
  "image-collision",
  "image-gap-replacement",
  "image-insecure-http",
  ...literalImageCases,
]);
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aO1sAAAAASUVORK5CYII=",
  "base64",
);
for (const name of new Set([...files, ...Array.from(literalImageCases, literalImageFile)]))
  await fs.writeFile(path.join(root, name), png);
const page = (
  mode,
) => `<!doctype html><meta charset="utf-8"><title>Oracle attachment safety fixture</title>
<style>body{font:18px system-ui;margin:30px}#prompt-textarea{width:600px;min-height:100px;white-space:pre-wrap}button{padding:8px}#chips{min-height:60px}article{padding:12px}.tile{display:inline-block;margin:4px}img{width:30px;height:30px}</style>
<h1>Oracle attachment safety fixture</h1><p>Synthetic page and files; no provider account.</p>
<button data-testid="profile-button">Synthetic profile</button><button data-testid="model-switcher-dropdown-button">GPT-5.5</button>
<button type="button" role="radio" data-mode="chat" aria-checked="${mode === "localized-work" ? "false" : "true"}">${mode.startsWith("localized") ? "Unterhaltung" : "Chat"}</button>
<${mode === "localized-work" ? "div" : 'button type="button"'} role="radio" data-mode="work" aria-checked="${mode === "localized-work" ? "true" : "false"}">${mode.startsWith("localized") ? "Arbeit" : "Work"}</${mode === "localized-work" ? "div" : "button"}>
${mode === "machine-work" ? '<button type="button" data-mode="work" data-state="active">Arbeit</button>' : ""}
${mode === "localized-chat" ? '<button type="button" aria-pressed="true">Work</button>' : ""}
<a class="__menu-item" href="/c/fixture-initial" aria-label="Synthetic Chat">Synthetic Chat</a>
<aside><div data-state="uploading">Unrelated activity</div></aside>
<main><div id="turns"></div>${mode.startsWith("image-fallback-") ? '<div id="fallback-composer">' : mode.startsWith("image-supported-root-scope-") ? '<form data-testid="composer-attachments">' : '<form data-testid="composer">'}${mode.startsWith("contenteditable") || mode.startsWith("image-pre-source-editor-") ? '<div id="prompt-textarea" contenteditable="true" role="textbox" data-placeholder="Ask anything"></div>' : '<textarea id="prompt-textarea" name="prompt-textarea" placeholder="Ask anything"></textarea>'}
<button type="button" ${mode.startsWith("generic-plus") ? 'id="unrelated-plus" aria-label="Add suggestion"' : 'id="composer-plus-btn"'} aria-expanded="false">+</button>
<input id="upload" type="file"><div id="chips"></div><div id="progress" style="display:none" data-state="uploading">Uploading</div>
<button type="button" ${mode === "missing-send" ? 'aria-label="Send prompt"' : 'data-testid="send-button"'} id="send">Send</button>${mode.startsWith("image-fallback-") ? "</div>" : "</form>"}</main>
<script>
const mode=${JSON.stringify(mode).replace(/</g, "\\u003c")};const imageMode=mode.startsWith('image-');const genericImageMode=mode.startsWith('image-generic-source-')||mode.startsWith('image-generic-progress-late-owner-');const genericOrdinaryMode=genericImageMode&&(mode.includes('-noun-')||mode.includes('-truncated-'));const genericOrdinaryLabel=mode==='image-generic-source-owned-truncated-wrong'?'unrelated…png':mode.includes('-noun-')?'attachment first.png':'fi…png';const firstLabelMode=mode.startsWith('image-first-label-');const unobservableFirst=mode.startsWith('image-first-label-unobservable-');const incompleteImageMode=mode.startsWith('image-incomplete-')||mode.startsWith('image-noun-')||mode.startsWith('image-initial-abbrev-chain-');const incompleteLabel=mode==='image-incomplete-stem-ordinary'?'first':mode.startsWith('image-noun-')?(mode.includes('-file-')?'file first.png':'attachment first.png'):'fi…png';const state={mode,assignments:[],sends:0,editorEnters:0,genericClicks:0,sendKeys:[],busy:false,focusRecoveries:0,secureContext:window.isSecureContext,labels:[]};
const report=()=>fetch('/events/'+mode,{method:'POST',body:JSON.stringify(state)});
const editor=document.querySelector('#prompt-textarea'), send=document.querySelector('#send'), progress=document.querySelector('#progress');
if(mode.startsWith('contenteditable')||mode.startsWith('image-pre-source-editor-'))Object.defineProperty(editor,'value',{get(){return this.innerText;},set(value){this.textContent=value;}});
let uploads=[];let busyTimer;
function busy(){clearTimeout(busyTimer);state.busy=true;progress.style.display='block';report();busyTimer=setTimeout(()=>{state.busy=false;progress.style.display='none';report();},3500);}
const fileInput=document.querySelector('#upload');
let preExistingTile,preExistingRemove;
let attributeCandidate,roleCandidate;
let scopeCandidate,scopeHolder;
if(mode.startsWith('image-pre-source-role-')){
 const holder=document.createElement('div');if(!mode.endsWith('-nonchip'))holder.dataset.testid='attachment-chip';
 if(mode.endsWith('-editor'))holder.setAttribute('contenteditable','true');
 roleCandidate=document.createElement('span');roleCandidate.setAttribute('role','group');roleCandidate.setAttribute('aria-label','Click to remove this file');holder.append(roleCandidate);
 document.querySelector(mode.endsWith('-outside')?'aside':'#chips').append(holder);
 state.roleCandidateInitiallyNonActionable=roleCandidate.getAttribute('role')==='group';report();
}
if(mode.startsWith('image-pre-source-scope-')){
 scopeHolder=document.createElement('div');if(mode.includes('-scope-editor-'))scopeHolder.setAttribute('contenteditable',mode.endsWith('-exit')?'true':'false');scopeCandidate=document.createElement('span');scopeCandidate.setAttribute('role','button');scopeCandidate.setAttribute('aria-label','Remove first.png');scopeCandidate.textContent='×';scopeHolder.append(scopeCandidate);document.querySelector(mode.endsWith('-outside')?'aside':'#chips').append(scopeHolder);state.scopeCandidateInitiallyNamed=scopeCandidate.hasAttribute('aria-label');report();
}
if(mode.startsWith('image-pre-source-attribute-')){
 const holder=document.createElement('div');if(!mode.endsWith('-unrecognized'))holder.dataset.testid='attachment-chip';if(mode.includes('-attribute-editor-'))holder.setAttribute('contenteditable',mode.endsWith('-exit')?'true':'false');
 attributeCandidate=document.createElement('span');attributeCandidate.setAttribute('role','button');attributeCandidate.textContent='×';holder.append(attributeCandidate);
 document.querySelector(mode.endsWith('-outside')?'aside':'#chips').append(holder);
 state.attributeCandidateInitiallyUnlabelled=!attributeCandidate.hasAttribute('aria-label');report();
}

if(mode==='image-pre-source-existing-hidden'){
 preExistingTile=document.createElement('div');preExistingTile.className='tile';preExistingTile.dataset.testid='attachment-chip';preExistingTile.style.display='none';
 preExistingRemove=document.createElement('button');preExistingRemove.type='button';preExistingRemove.textContent='×';preExistingRemove.setAttribute('aria-label','Remove file 1: first.png');preExistingTile.append(preExistingRemove);document.querySelector('#chips').append(preExistingTile);
}
if(mode.endsWith('file-handler-switch')){
 const value=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value');
 Object.defineProperty(fileInput,'value',{get(){return value.get.call(this);},set(next){value.set.call(this,next);if(state.fileHandlerRan){state.selectionAfterHandler=this.files.length;report();}}});
}
fileInput.onchange=async event=>{
 if(mode.endsWith('file-handler-switch')){state.fileHandlerRan=true;state.selectionAfterHandler=event.target.files.length;history.replaceState({},'', '/g/project-b/project?mode='+mode);report();return;}
 for(const file of Array.from(event.target.files||[])){
  uploads.push(file);state.assignments.push({name:file.name,bytes:Array.from(new Uint8Array(await file.arrayBuffer()))});
  if(mode==='image-pre-source-existing-hidden'){
   preExistingTile.style.display='block';state.labels.push(file.name);state.displayedName=file.name;state.preExistingRevealed=true;report();
   setTimeout(()=>{preExistingRemove.setAttribute('aria-label','Remove file 1: first.webp');state.labels.push('first.webp');state.displayedName='first.webp';report();},500);
   continue;
  }
  if(scopeHolder){
   scopeHolder.setAttribute('data-testid',mode.endsWith('-unrecognized')?'other-pane':'attachment-chip');scopeHolder.removeAttribute('data-testid');if(mode.includes('-scope-editor-')){scopeHolder.setAttribute('contenteditable',mode.endsWith('-exit')?'false':'true');state.scopeEditorChanged=true;}state.scopeOnlyTransient=true;state.scopeCandidateStillConnected=scopeCandidate.isConnected;report();
  }
  if(roleCandidate){roleCandidate.setAttribute('role','button');roleCandidate.setAttribute('role','group');state.roleOnlyTransient=true;state.roleCandidateStillConnected=roleCandidate.isConnected;report();}
  if(attributeCandidate){
   attributeCandidate.setAttribute('aria-label','Remove '+file.name);attributeCandidate.removeAttribute('aria-label');if(mode.includes('-attribute-editor-')){attributeCandidate.parentElement.setAttribute('contenteditable',mode.endsWith('-exit')?'false':'true');state.attributeEditorBoundaryChanged=true;}state.attributeOnlyTransientLabel=true;state.attributeCandidateStillConnected=attributeCandidate.isConnected;report();
  }
  const tile=document.createElement('div');tile.className='tile';tile.dataset.testid='attachment-chip';if(mode.startsWith('image-pre-source-editor-attribute-'))tile.setAttribute('contenteditable',mode.endsWith('-exit')?'true':'false');if(mode.startsWith('image-literal-wrapper-')){tile.setAttribute('role','group');tile.setAttribute('aria-label',file.name);state.filenameWrapperLabel=file.name;report();}if(mode.startsWith('image-supported-root-scope-'))tile.removeAttribute('data-testid');
  if(mode==='image-pre-source-hidden-replacement'||mode==='image-pre-source-hidden-same')tile.style.display='none';
  const img=document.createElement('img');img.alt='Image preview';img.src=URL.createObjectURL(file);tile.append(img);
  const remove=document.createElement(unobservableFirst||mode==='image-supported-named-source'||mode.startsWith('image-supported-root-scope-')||mode==='image-supported-nested-detachment'||mode==='image-supported-nested-deep-detachment'||mode==='image-supported-nested-same'||mode.startsWith('image-supported-scope-attribute-')&&mode!=='image-supported-scope-attribute-japanese'?'span':'button');if(unobservableFirst||mode==='image-supported-named-source'||mode.startsWith('image-supported-root-scope-')||mode==='image-supported-nested-detachment'||mode==='image-supported-nested-deep-detachment'||mode==='image-supported-nested-same'||mode.startsWith('image-supported-scope-attribute-'))remove.setAttribute('role','button');remove.type='button';if(!mode.startsWith('image-label-init-'))remove.setAttribute('aria-label',(mode.startsWith('image-supported-root-scope-')||mode==='image-supported-nested-detachment'||mode==='image-supported-nested-deep-detachment'||mode==='image-supported-nested-same'||mode.startsWith('image-supported-scope-attribute-'))?'Remove '+file.name:mode.startsWith('image-literal-')?(mode.includes('-ui-colon-')?'Remove file 1: ':'Remove ')+file.name:mode.startsWith('image-noun-')?'Remove '+incompleteLabel:imageMode&&!genericImageMode&&!unobservableFirst?'Remove file 1: '+(incompleteImageMode?incompleteLabel:mode==='image-batch-first-unknown'?'first-copy.png':firstLabelMode?(mode.endsWith('unknown-gap')?'first-copy.png':'first(1).png'):file.name):'Remove attachment');if(mode==='image-supported-scope-attribute-japanese'){tile.removeAttribute('data-testid');tile.setAttribute('data-composer-attachments','');remove.setAttribute('aria-label',file.name+' を削除');}remove.textContent='×';remove.onclick=()=>tile.remove();let inner=null,outer=null;if(mode.startsWith('image-supported-root-scope-')||mode==='image-supported-nested-detachment'||mode==='image-supported-nested-deep-detachment'||mode==='image-supported-nested-same'||mode.startsWith('image-supported-scope-attribute-')){inner=document.createElement('div');inner.append(remove);if(mode==='image-supported-nested-deep-detachment'){outer=document.createElement('div');outer.append(inner);tile.append(outer);}else tile.append(inner);}else tile.append(remove);document.querySelector('#chips').append(tile);
  if(imageMode){
   const rename=(control,name)=>{control.setAttribute('aria-label',(mode.startsWith('image-supported-root-scope-')||mode==='image-supported-nested-detachment'||mode==='image-supported-nested-deep-detachment'||mode==='image-supported-nested-same'||mode.startsWith('image-supported-scope-attribute-'))?'Remove '+name:mode.startsWith('image-literal-')?(mode.includes('-ui-colon-')?'Remove file 1: ':'Remove ')+name:(mode.startsWith('image-noun-')&&name===incompleteLabel||genericOrdinaryMode&&name===genericOrdinaryLabel&&mode.includes('-noun-'))?'Remove '+name:'Remove file 1: '+name);state.labels.push(name);state.displayedName=name;report();};
   if(incompleteImageMode){
    rename(remove,incompleteLabel);
    const receiptDeadline=Date.now()+5000;
    const afterIncompleteReceipt=()=>{
     const receipt=[...(globalThis.__oracleAttachmentEvidence?.values()??[])].find(e=>e.control===remove);
     if(!receipt){if(Date.now()<receiptDeadline)setTimeout(afterIncompleteReceipt,25);return;}
     state.incompleteReceiptConfirmed=true;report();
     if(mode.startsWith('image-initial-abbrev-chain-'))setTimeout(()=>{
      rename(remove,mode.endsWith('-alias')?'first(1).png':file.name);
      setTimeout(()=>{
        state.abbrevOwnerAfterAlias=[...(globalThis.__oracleAttachmentEvidence?.values()??[])].some(e=>e.control===remove);report();
        const label=mode.endsWith('-alias')?'attachment first(1).png':'attachment first.png';
        if(mode.endsWith('-replacement')){tile.remove();state.labels.push('<empty>');const repl=tile.cloneNode(true);document.querySelector('#chips').append(repl);repl.querySelector('button').setAttribute('aria-label','Remove '+label);state.labels.push(label);report();return;}
        remove.setAttribute('aria-label','Remove '+label);state.labels.push(label);report();
        if(mode.endsWith('-webp'))setTimeout(()=>rename(remove,'first.webp'),350);
      },650);
     },120);
     if(mode==='image-incomplete-direct-webp'||mode==='image-noun-attachment-webp')setTimeout(()=>rename(remove,'first.webp'),450);
     if(mode==='image-incomplete-named-ordinary'||mode==='image-incomplete-named-webp')setTimeout(()=>{
      rename(remove,file.name);if(mode.endsWith('webp'))setTimeout(()=>rename(remove,'first.webp'),350);
     },450);
     if(mode==='image-incomplete-replacement-webp')setTimeout(()=>{
      tile.remove();state.labels.push('<empty>');report();
      setTimeout(()=>{const replacement=tile.cloneNode(true),control=replacement.querySelector('button');document.querySelector('#chips').append(replacement);rename(control,file.name);busy();setTimeout(()=>rename(control,'first.webp'),300);},180);
     },300);
    };
    setTimeout(afterIncompleteReceipt,25);
   }else if(firstLabelMode){
    // The first label is already collision-renamed or unrelated. Never mount
    // the exact original first; wait for actual ordinary ownership evidence.
    if(unobservableFirst){state.displayedName=file.name;state.labels.push('<unobservable>');report();}
    else rename(remove,mode.endsWith('unknown-gap')?'first-copy.png':'first(1).png');
    const receiptDeadline=Date.now()+5000;
    const afterFirstLabelReceipt=()=>{
     const receipt=[...(globalThis.__oracleAttachmentEvidence?.values()??[])].find(e=>e.control===remove);
     if(!receipt){if(Date.now()<receiptDeadline)setTimeout(afterFirstLabelReceipt,25);return;}
     state.firstLabelReceiptConfirmed=true;report();
     if(mode.endsWith('-gap')){
      setTimeout(()=>{tile.remove();state.labels.push('<empty>');report();
       setTimeout(()=>{const replacement=tile.cloneNode(true);let control=replacement.querySelector('button');
        if(!control){control=document.createElement('button');control.type='button';control.textContent='×';replacement.querySelector('[role=button]').replaceWith(control);}
        document.querySelector('#chips').append(replacement);rename(control,file.name);busy();
        setTimeout(()=>rename(control,'first.webp'),300);
       },180);
      },300);
     }else if(mode==='image-first-label-alias-success'){
      setTimeout(()=>rename(remove,'first(2).webp'),300);
     }
    };
    setTimeout(afterFirstLabelReceipt,25);
   }else if(!genericImageMode){if(mode==='image-batch-first-unknown')state.labels.push('first-copy.png');if(!mode.startsWith('image-label-init-delayed-'))rename(remove,file.name);}
   else if(genericOrdinaryMode){
    state.displayedName=file.name;state.labels.push('<generic>');report();
    const transition=()=>{
      state.genericBeforeConfirmation=![...(globalThis.__oracleAttachmentEvidence?.values()??[])].some(e=>e.control===remove);rename(remove,genericOrdinaryLabel);report();
      if(mode.endsWith('-reversion-webp')){remove.setAttribute('aria-label','Remove attachment');state.labels.push('<generic>');setTimeout(()=>rename(remove,'first.webp'),500);return;}
      const until=Date.now()+5000;
      const afterRelabelReceipt=()=>{const receipt=[...(globalThis.__oracleAttachmentEvidence?.values()??[])].find(e=>e.control===remove&&e.label===remove.getAttribute('aria-label'));if(!receipt){if(Date.now()<until)setTimeout(afterRelabelReceipt,20);return;}state.genericOrdinaryReceiptConfirmed=true;report();
        if(mode.endsWith('-replacement-webp'))setTimeout(()=>{tile.remove();state.labels.push('<empty>');const replacement=tile.cloneNode(true),control=replacement.querySelector('button');document.querySelector('#chips').append(replacement);rename(control,file.name);busy();setTimeout(()=>rename(control,'first.webp'),350);},300);
        else if(mode.endsWith('-named-webp'))setTimeout(()=>{rename(remove,file.name);setTimeout(()=>rename(remove,'first.webp'),350);},300);
        else if(mode.endsWith('-webp'))setTimeout(()=>rename(remove,'first.webp'),350);
      };setTimeout(afterRelabelReceipt,20);
    };
    if(mode.includes('-owned-')){const until=Date.now()+5000;const afterOwner=()=>{const receipt=[...(globalThis.__oracleAttachmentEvidence?.values()??[])].find(e=>e.control===remove);if(!receipt){if(Date.now()<until)setTimeout(afterOwner,25);return;}state.genericPriorOwnerConfirmed=true;state.genericPriorFileListEmpty=fileInput.files.length===0;report();setTimeout(transition,120);};setTimeout(afterOwner,25);}else if(mode.endsWith('-batched-ordinary'))transition();else setTimeout(transition,30);
   }else if(mode.startsWith('image-generic-progress-late-owner-')){
    state.displayedName=file.name;state.labels.push('<generic>');send.disabled=true;report();
    setTimeout(()=>{rename(remove,file.name);state.namedProgressBeforeOwner=state.busy&&![...(globalThis.__oracleAttachmentEvidence?.values()??[])].some(e=>e.control===remove);report();},10);
    setTimeout(()=>{clearTimeout(busyTimer);state.busy=false;progress.style.display='none';state.progressStoppedBeforeOwner=![...(globalThis.__oracleAttachmentEvidence?.values()??[])].some(e=>e.control===remove);report();},35);
    const until=Date.now()+5000;
    const afterLateReceipt=()=>{const receipt=[...(globalThis.__oracleAttachmentEvidence?.values()??[])].find(e=>e.control===remove&&e.label===remove.getAttribute('aria-label'));if(!receipt){if(Date.now()<until)setTimeout(afterLateReceipt,5);return;}
      state.lateOwnerConfirmed=!state.busy&&state.progressStoppedBeforeOwner;report();
      if(mode.endsWith('-replacement-webp'))setTimeout(()=>{tile.remove();state.labels.push('<empty>');const replacement=tile.cloneNode(true),control=replacement.querySelector('button');document.querySelector('#chips').append(replacement);rename(control,file.name);busy();setTimeout(()=>{rename(control,'first.webp');send.disabled=false;report();},350);},300);
      else setTimeout(()=>{rename(remove,'first.webp');send.disabled=false;report();},350);
    };setTimeout(afterLateReceipt,40);
   }else{
    state.displayedName=file.name;state.labels.push('<generic>');report();
    // Observe (do not write) the actual ordinary per-file receipt. This makes
    // the transition reproduce an owned unnamed card, not an invented binding.
    const receiptDeadline=Date.now()+5000;
    const afterGenericReceipt=()=>{
     const receipt=[...(globalThis.__oracleAttachmentEvidence?.values()??[])].find(e=>e.control===remove);
     if(!receipt){if(Date.now()<receiptDeadline)setTimeout(afterGenericReceipt,25);return;}
     state.genericReceiptConfirmed=true;report();
     if(mode==='image-generic-source-gap'){
      tile.remove();state.labels.push('<empty>');report();
      setTimeout(()=>{const replacement=tile.cloneNode(true),control=replacement.querySelector('button');
       document.querySelector('#chips').append(replacement);rename(control,file.name);busy();
       setTimeout(()=>rename(control,'first.webp'),300);
      },180);
     }else if(mode==='image-generic-source-success'){
      rename(remove,file.name);busy();setTimeout(()=>rename(remove,'first.webp'),300);
     }else if(mode==='image-generic-source-no-name'){
      // Allow the upload helper to consume the confirmed unnamed receipt first.
      setTimeout(()=>rename(remove,'first.webp'),450);
     }
    };
    setTimeout(afterGenericReceipt,25);
   }
   if(mode.startsWith('image-named-generic-')||mode.startsWith('image-named-abbrev-')){
    const transition=()=>{
      state.namedBeforeConfirmation=![...(globalThis.__oracleAttachmentEvidence?.values()??[])].some(e=>e.control===remove);
      const label=mode.startsWith('image-named-abbrev-')?(mode.includes('-leading-')?(mode.endsWith('-wrong')?'…bogus.png':mode.endsWith('-alias')?'…rst(1).png':mode.endsWith('-extension-only')?'….png':'…rst.png'):mode.includes('-collision-prefix-')?(mode.endsWith('-wrong')?'other(1)…':mode.endsWith('-partial-extension')?'first(1).p…':'first(1)…'):mode.includes('-truncated-')?'fi…png':mode.includes('-noun-')&&(mode.includes('-stem-')||mode.endsWith('-stem'))?(mode.endsWith('-alias')?'attachment first(1)':'attachment first'):mode.includes('-stem-')?'first':'attachment first.png'):'<generic>';
      remove.setAttribute('aria-label',label==='<generic>'?'Remove attachment':mode.includes('-noun-')?'Remove '+label:'Remove file 1: '+label);state.labels.push(label);report();
      const until=Date.now()+5000;
      const afterReceipt=()=>{
        const receipt=[...(globalThis.__oracleAttachmentEvidence?.values()??[])].find(e=>e.control===remove&&e.label===remove.getAttribute('aria-label'));
        if(!receipt){if(Date.now()<until)setTimeout(afterReceipt,20);return;}
        state.namedGenericOwnerConfirmed=true;report();
        if(mode.endsWith('-replacement-webp'))setTimeout(()=>{tile.remove();state.labels.push('<empty>');const replacement=tile.cloneNode(true),control=replacement.querySelector('button');document.querySelector('#chips').append(replacement);rename(control,file.name);busy();setTimeout(()=>rename(control,'first.webp'),350);},300);
        else if(mode.endsWith('-named-webp'))setTimeout(()=>{rename(remove,file.name);setTimeout(()=>rename(remove,'first.webp'),350);},300);
        else if(mode.endsWith('-webp'))setTimeout(()=>rename(remove,'first.webp'),350);
      };setTimeout(afterReceipt,20);
    };
    if(mode.includes('-batched-'))transition();else setTimeout(transition,30);
   }
   if(mode.startsWith('image-retained-owner-')){
    const until=Date.now()+5000;
    const afterOriginalReceipt=()=>{const receipt=[...(globalThis.__oracleAttachmentEvidence?.values()??[])].find(e=>e.control===remove&&e.label===remove.getAttribute('aria-label'));
      if(!receipt){if(Date.now()<until)setTimeout(afterOriginalReceipt,20);return;}
      state.priorNamedOwnerConfirmed=true;report();
      setTimeout(()=>{
        const label=mode.includes('-generic-')?'<generic>':'attachment first.png';
        remove.setAttribute('aria-label',label==='<generic>'?'Remove attachment':'Remove '+label);
        state.labels.push(label);state.relabelAfterOwner=true;report();
        if(mode.endsWith('-replacement-webp'))setTimeout(()=>{tile.remove();state.labels.push('<empty>');const replacement=tile.cloneNode(true),control=replacement.querySelector('button');document.querySelector('#chips').append(replacement);rename(control,file.name);busy();setTimeout(()=>rename(control,'first.webp'),350);},300);
        else if(mode.endsWith('-restored-webp'))setTimeout(()=>{rename(remove,file.name);setTimeout(()=>rename(remove,'first.webp'),350);},300);
        else if(mode.endsWith('-webp'))setTimeout(()=>rename(remove,'first.webp'),350);
      },120);
    };setTimeout(afterOriginalReceipt,20);
   }
   if(mode.startsWith('image-retained-alias-')){
    const until=Date.now()+5000;
    const afterOriginalReceipt=()=>{
      const receipt=[...(globalThis.__oracleAttachmentEvidence?.values()??[])].find(e=>e.control===remove&&e.label===remove.getAttribute('aria-label'));
      if(!receipt){if(Date.now()<until)setTimeout(afterOriginalReceipt,20);return;}
      state.priorAliasOwnerConfirmed=true;report();
      setTimeout(()=>{
        rename(remove,mode.includes('-wrong-')?'first-copy.png':'first(1).png');state.intermediateAlias=true;report();
        setTimeout(()=>{
          state.ownerAfterAlias=[...(globalThis.__oracleAttachmentEvidence?.values()??[])].some(e=>e.control===remove);report();
          if(mode==='image-retained-alias-ordinary')return;
          if(mode==='image-retained-alias-webp'){rename(remove,'first(1).webp');return;}
          if(mode.includes('-replacement-')){tile.remove();state.labels.push('<empty>');const replacement=tile.cloneNode(true);document.querySelector('#chips').append(replacement);const control=replacement.querySelector('button');control.setAttribute('aria-label','Remove attachment first(1).png');state.labels.push('attachment first(1).png');report();return;}
          const label=mode.includes('-generic-')?'<generic>':'attachment first(1).png';remove.setAttribute('aria-label',label==='<generic>'?'Remove attachment':'Remove '+label);state.labels.push(label);report();
          if(mode.endsWith('-webp'))setTimeout(()=>rename(remove,'first(1).webp'),350);
        },850);
      },120);
    };setTimeout(afterOriginalReceipt,25);
   }
   if(mode.startsWith('image-ordinary-sequence-')){
    const until=Date.now()+5000;
    const afterReceipt=()=>{
      const receipt=[...(globalThis.__oracleAttachmentEvidence?.values()??[])].find(e=>e.control===remove&&e.label===remove.getAttribute('aria-label'));
      if(!receipt){if(Date.now()<until)setTimeout(afterReceipt,20);return;}
      state.sequenceOwnerConfirmed=true;report();
      const first=mode.endsWith('-truncated')?'fi…png':'first';
      const second=mode.endsWith('-collision-noun')?'attachment first(1).png':mode.endsWith('-ellipsis')?'fi…png':mode.endsWith('-wrong-stem')?'unrelated':mode.endsWith('-wrong-extension')?'fi…jpg':mode.endsWith('-generic')?'<generic>':'attachment first.png';
      const change=(label,control=remove)=>{control.setAttribute('aria-label',label==='<generic>'?'Remove attachment':label.startsWith('attachment ')?'Remove '+label:'Remove file 1: '+label);state.labels.push(label);report();};
      setTimeout(()=>{
        change(first);
        const next=()=>{
          state.sequenceOwnerAfterFirst=[...(globalThis.__oracleAttachmentEvidence?.values()??[])].some(e=>e.control===remove);report();
          if(mode.endsWith('-replacement')){tile.remove();state.labels.push('<empty>');const repl=tile.cloneNode(true);document.querySelector('#chips').append(repl);change(second,repl.querySelector('button'));return;}
          change(second);
          if(mode.endsWith('-webp'))setTimeout(()=>rename(remove,'first.webp'),350);
        };
        if(mode.endsWith('-batched'))next();else setTimeout(next,650);
      },120);
    };setTimeout(afterReceipt,25);
   }
   if(mode.startsWith('image-first-named-')){
    const until=Date.now()+5000;const wait=()=>{
      const receipt=[...(globalThis.__oracleAttachmentEvidence?.values()??[])].find(e=>e.control===remove&&e.label===remove.getAttribute('aria-label'));
      if(!receipt){if(Date.now()<until)setTimeout(wait,25);return;}
      state.firstNamedOwnerConfirmed=true;report();
      setTimeout(()=>{const label=mode.endsWith('-stem')?'unrelated':mode.includes('-unrelated-')?'unrelated…png':'fi…png';remove.setAttribute('aria-label','Remove file 1: '+label);state.labels.push(label);report();},120);
    };setTimeout(wait,25);
   }
   if(mode.startsWith('image-literal-')){
    const newLiteralCase=mode.startsWith('image-literal-remove-')||mode.startsWith('image-literal-wrapper-')||mode.startsWith('image-literal-action-alias-');
    const relabel=()=>{if(mode.endsWith('-extra-webp')){const extra=document.createElement('button');extra.type='button';extra.setAttribute('aria-label','Remove first.webp');extra.textContent='×';tile.append(extra);state.actualAliasExtraRemove=true;report();}if(mode.endsWith('-webp'))rename(remove,mode.endsWith('-stripped-webp')?(mode.includes('-remove-')?'bg.webp':'first.webp'):file.name.replace(/\\.png$/,'.webp'));else if(mode.endsWith('-collision'))rename(remove,file.name.replace(/\\.png$/,'(1).png'));};
    if(mode.includes('-stem-')||mode.includes('-truncated-')||mode.includes('-stemtruncated-')){
      setTimeout(()=>{state.literalStemBeforeOwner=![...(globalThis.__oracleAttachmentEvidence?.values()??[])].some(e=>e.control===remove);rename(remove,mode.includes('-stemtruncated-')?file.name.replace(/first\\.png$/,'fi…st'):mode.includes('-truncated-')?file.name.replace(/first\\.png$/,'fi…png'):file.name.replace(/\\.png$/,''));const until=Date.now()+5000;const confirmed=()=>{if([...(globalThis.__oracleAttachmentEvidence?.values()??[])].some(e=>e.control===remove)){state.literalStemOwnerConfirmed=true;report();if(mode.endsWith('-webp'))setTimeout(()=>rename(remove,file.name.replace(/\\.png$/,'.webp')),350);}else if(Date.now()<until)setTimeout(confirmed,20);};setTimeout(confirmed,20);},30);
    }else if(newLiteralCase){
      if(mode.endsWith('-ambiguous')){const extra=document.createElement('button');extra.type='button';extra.setAttribute('aria-label','Remove attachment');extra.textContent='×';tile.append(extra);state.actualExtraRemove=true;report();}
      else{const until=Date.now()+5000;const verifyOwner=()=>{if([...(globalThis.__oracleAttachmentEvidence?.values()??[])].some(e=>e.control===remove)){state.actualOwnerConfirmed=true;report();setTimeout(relabel,120);}else if(Date.now()<until)setTimeout(verifyOwner,25);};setTimeout(verifyOwner,25);}
    }else setTimeout(relabel,500);
   }
   if(mode.startsWith('image-label-init-delayed-')){
    state.initialMountUnlabelled=!remove.hasAttribute('aria-label');report();
    if(mode.endsWith('-reinsert-webp'))setTimeout(()=>{remove.remove();tile.append(remove);state.unlabelledMountInterrupted=true;report();},65);
    setTimeout(()=>{rename(remove,file.name);state.delayedInitialLabel=true;report();const until=Date.now()+5000;const owner=()=>{if([...(globalThis.__oracleAttachmentEvidence?.values()??[])].some(e=>e.control===remove)){state.delayedLabelOwnerConfirmed=true;report();if(mode.endsWith('-loss-webp')){remove.removeAttribute('aria-label');rename(remove,file.name);state.initialLabelLoss=true;report();}setTimeout(()=>rename(remove,'first.webp'),350);}else if(Date.now()<until)setTimeout(owner,25);};setTimeout(owner,25);},200);
   }
   if(mode==='image-label-init-webp'||mode==='image-label-init-loss-webp'||mode==='image-label-bound-loss-webp'){
    if(mode==='image-label-init-loss-webp'){remove.removeAttribute('aria-label');rename(remove,file.name);state.initialLabelLoss=true;report();}
    if(mode==='image-label-bound-loss-webp')setTimeout(()=>{remove.removeAttribute('aria-label');rename(remove,file.name);state.boundLabelLoss=true;report();},300);
    setTimeout(()=>rename(remove,'first.webp'),700);
   }
   if(mode.startsWith('image-supported-')){
    const extra=()=>{const holder=document.createElement('div');holder.dataset.testid='attachment-chip';const control=document.createElement('span');control.setAttribute('role','button');control.setAttribute('aria-label',mode==='image-supported-extra-named'?'Remove second.png':'Remove attachment');control.textContent='×';holder.append(control);return holder;};
    if(mode.startsWith('image-supported-role-')&&mode.endsWith('-detachment')){
      const holder=extra(),control=holder.firstChild;control.setAttribute('role',mode.includes('-gained-')?'group':'button');control.setAttribute('aria-label','Click to remove this file');document.querySelector('#chips').append(holder);control.remove();control.setAttribute('role',mode.includes('-gained-')?'button':'group');state.historicalOpaqueRoleChanged=true;state.nestedRemoved=!control.isConnected;report();setTimeout(()=>rename(remove,'first.webp'),700);
    }else if(mode.startsWith('image-supported-root-scope-')&&mode.endsWith('-detachment')||mode==='image-supported-nested-detachment'||mode==='image-supported-nested-deep-detachment'){
      const survivor=extra(),control=survivor.firstChild;control.setAttribute('aria-label','Remove '+file.name);document.querySelector('#chips').append(survivor);
      remove.remove();inner.remove();outer?.remove();if(mode==='image-supported-root-scope-cleared-detachment')document.querySelector('form').setAttribute('data-testid','composer');state.nestedRemoved=true;report();setTimeout(()=>rename(control,'first.webp'),700);
    }else if(mode==='image-supported-scope-attribute-cleared'||mode==='image-supported-scope-attribute-changed'||mode==='image-supported-scope-attribute-japanese'){
      const survivor=extra(),control=survivor.firstChild;control.setAttribute('aria-label','Remove '+file.name);document.querySelector('#chips').append(survivor);
      remove.remove();
      if(mode.endsWith('-japanese'))tile.removeAttribute('data-composer-attachments');else if(mode.endsWith('-cleared'))tile.removeAttribute('data-testid');else tile.setAttribute('data-testid','unrelated-pane');
      state.historicalScopeLost=true;report();setTimeout(()=>rename(control,'first.webp'),700);
    }else if(mode==='image-supported-scope-attribute-continuous'){
      tile.setAttribute('data-testid','upload-card');state.scopeContinuous=true;report();
    }else if(mode==='image-supported-scope-attribute-foreign'||mode==='image-supported-scope-attribute-nonchip'){
      const wrapper=document.createElement('div'),control=document.createElement('span');
      wrapper.dataset.testid=mode.endsWith('-foreign')?'attachment-chip':'unrelated-pane';
      control.setAttribute('role','button');control.setAttribute('aria-label','Remove '+file.name);control.textContent='unrelated';wrapper.append(control);
      document.querySelector(mode.endsWith('-foreign')?'aside':'form').append(wrapper);
      control.remove();wrapper.setAttribute('data-testid','unrelated-panel');state.scopeUnrelated=true;report();
    }else if(mode==='image-supported-nested-nonchip'){
      const sibling=document.createElement('div'),wrapper=document.createElement('div'),control=document.createElement('span');control.setAttribute('role','button');control.setAttribute('aria-label','Remove '+file.name);control.textContent='not attachment';wrapper.append(control);sibling.append(wrapper);document.querySelector('form,#fallback-composer').append(sibling);control.remove();wrapper.remove();sibling.remove();state.nestedNonchip=true;report();
    }else if(mode==='image-supported-nested-foreign'){
      const foreign=document.createElement('div'),holder=extra(),control=holder.firstChild,wrapper=document.createElement('div');control.setAttribute('aria-label','Remove '+file.name);wrapper.append(control);holder.append(wrapper);foreign.append(holder);document.querySelector('aside').append(foreign);control.remove();wrapper.remove();foreign.remove();state.nestedForeign=true;report();
    }

    if(mode==='image-supported-transient-role'){const second=extra();document.querySelector('#chips').append(second);second.remove();state.supportedExtra=true;report();}
    if(mode==='image-supported-outside-role'){document.querySelector('aside').append(extra());state.supportedOutside=true;report();}
    if(mode==='image-supported-extra-role'||mode==='image-supported-extra-named')setTimeout(()=>{document.querySelector('#chips').append(extra());state.supportedExtra=true;report();},300);
    if(!mode.endsWith('-detachment')&&mode!=='image-supported-scope-attribute-cleared'&&mode!=='image-supported-scope-attribute-changed'&&mode!=='image-supported-scope-attribute-japanese')setTimeout(()=>rename(remove,'first.webp'),700);
   }
   if(mode==='image-fast-webp'||mode==='image-send-remount')setTimeout(()=>rename(remove,'first(1).webp'),100);
   if(mode.startsWith('image-pre-source-attribute-')||mode.startsWith('image-pre-source-role-')||mode.startsWith('image-pre-source-scope-'))setTimeout(()=>rename(remove,'first.webp'),700);
   if(mode==='image-batch-optimized-aba'){
    setTimeout(()=>rename(remove,'first.webp'),100);
    setTimeout(()=>{rename(remove,'unrelated.png');rename(remove,'first.webp');state.batchedRelabels=true;report();},350);
   }
   if(mode==='image-batch-source-aba'||mode==='image-batch-compatible-alias'){
    setTimeout(()=>{rename(remove,mode==='image-batch-source-aba'?'unrelated.png':'first(1).png');rename(remove,file.name);state.batchedRelabels=true;report();},150);
    setTimeout(()=>rename(remove,'first.webp'),500);
   }
   if(mode==='image-batch-first-unknown')setTimeout(()=>rename(remove,'first.webp'),500);
   if(mode.startsWith('image-pre-source-editor-')){
    const second=tile.cloneNode(true),other=second.querySelector('button');document.querySelector('#chips').append(second);rename(other,file.name);if(mode.startsWith('image-pre-source-editor-attribute-')){other.closest('.tile').setAttribute('contenteditable','false');remove.remove();tile.setAttribute('contenteditable',mode.endsWith('-exit')?'false':'true');state.editorBoundaryChangedInPlace=tile.isConnected&&tile.parentElement===document.querySelector('#chips')&&!remove.isConnected;state.editorBoundaryFinal=tile.getAttribute('contenteditable');}else if(mode.endsWith('-wrapper-reparent')){remove.remove();editor.append(tile);state.reparentedOriginalWrapperInEditor=tile.isConnected&&editor.contains(tile)&&!remove.isConnected;}else{editor.append(remove);state.reparentedOriginalInEditor=remove.isConnected&&editor.contains(remove);}report();setTimeout(()=>rename(other,'first.webp'),500);
   }
   if(mode==='image-pre-source-same-batch-replacement'||mode==='image-pre-source-same-batch-ambiguity'){
    const second=tile.cloneNode(true),other=second.querySelector('button');document.querySelector('#chips').append(second);rename(other,file.name);
    const replaced=mode.endsWith('replacement');(replaced?tile:second).remove();state.sameBatchAmbiguous=true;state.labels.push(replaced?'<original-removed>':'<duplicate-removed>');report();
    setTimeout(()=>rename(replaced?other:remove,'first.webp'),500);
   }
   if(mode==='image-pre-source-hidden-replacement'){
    state.initialHidden=true;report();
    setTimeout(()=>{tile.remove();state.labels.push('<hidden-removed>');report();const replacement=tile.cloneNode(true);replacement.style.display='block';const control=replacement.querySelector('button');document.querySelector('#chips').append(replacement);rename(control,file.name);setTimeout(()=>rename(control,'first.webp'),350);},200);
   }
   if(mode==='image-pre-source-hidden-same'){
    state.initialHidden=true;report();setTimeout(()=>{tile.style.display='block';state.sameHiddenRevealed=true;report();},200);setTimeout(()=>rename(remove,'first.webp'),550);
   }
   if(mode==='image-pre-source-outside-batch'){
    const aside=document.querySelector('aside'),extra=tile.cloneNode(true);aside.append(extra);extra.remove();state.outsideTransient=true;report();setTimeout(()=>rename(remove,'first.webp'),500);
   }
   if(mode==='image-send-remount'){
    setTimeout(()=>{send.remove();state.sendTemporarilyMissing=true;report();},180);
    setTimeout(()=>{document.querySelector('form,#fallback-composer').append(send);state.sendRemounted=true;report();},850);
   }
   if(mode.startsWith('image-fallback-send-remount-')){
    const boundRoot=document.querySelector('#fallback-composer');
    setTimeout(()=>{send.remove();state.sendTemporarilyMissing=true;report();},180);
    setTimeout(()=>{
     if(mode.endsWith('-replacement')){tile.remove();const replacement=tile.cloneNode(true);boundRoot.querySelector('#chips').append(replacement);state.fallbackControlReplacement=true;rename(replacement.querySelector('button'),'first.webp');}
     else if(mode.endsWith('-editor-gap')){editor.remove();state.fallbackEditorRemoved=true;report();setTimeout(()=>{boundRoot.prepend(editor);rename(remove,'first.webp');},80);}
     else if(mode.endsWith('-webp'))rename(remove,'first.webp');
    },470);
    setTimeout(()=>{boundRoot.append(send);state.sendRemounted=true;report();},850);
   }
   if(mode==='image-collision')setTimeout(()=>rename(remove,'first(1).png'),100);
   if(mode==='image-pre-source-ambiguity'){
    // Two controls are visible in the very first assigned-source sample.
    const survivor=tile.cloneNode(true);const survivorControl=survivor.querySelector('button');
    document.querySelector('#chips').append(survivor);rename(survivorControl,file.name);
    setTimeout(()=>{tile.remove();state.labels.push('<assigned-control-removed>');report();},180);
    setTimeout(()=>rename(survivorControl,'first.webp'),650);
   }
   if(mode==='image-idle-source-gap'||mode==='image-idle-source-success'){
    // Provider chip mounts before any progress marker. Bind this original
    // control now, even though the upload is not yet processing.
    send.disabled=true;state.initialSourceIdle=!state.busy;report();
    if(mode==='image-idle-source-gap'){
     setTimeout(()=>{tile.remove();state.labels.push('<empty>');report();},180);
     setTimeout(()=>{const replacement=tile.cloneNode(true);const control=replacement.querySelector('button');
      document.querySelector('#chips').append(replacement);rename(control,file.name);busy();state.replacementProgress=true;report();
      setTimeout(()=>{rename(control,'first.webp');send.disabled=false;report();},300);
     },650);
    }else{
     setTimeout(()=>{busy();state.sameSourceProgress=true;report();},500);
     setTimeout(()=>{rename(remove,'first.webp');send.disabled=false;report();},850);
    }
   }
   if(mode==='image-delayed-webp'){
    // Original processing marker clears while Send is still unavailable.
    setTimeout(()=>{state.busy=false;progress.style.display='none';send.disabled=true;state.idleWhileDisabled=true;report();},150);
    setTimeout(()=>{rename(remove,'first(1).webp');send.disabled=false;state.enabledAfterOptimization=true;report();},750);
   }
   if(mode==='image-gap-replacement'){
    setTimeout(()=>{tile.remove();state.labels.push('<empty>');report();},180);
    setTimeout(()=>{
     const replacement=tile.cloneNode(true);const control=replacement.querySelector('button');
     document.querySelector('#chips').append(replacement);rename(control,file.name);
     setTimeout(()=>rename(control,'first.webp'),300);
    },650);
   }
  }
 }
 event.target.value='';if(mode!=='image-idle-source-gap'&&mode!=='image-idle-source-success')busy();
 if(mode==='image-progress-restart'){
  setTimeout(()=>{state.busy=false;progress.style.display='none';state.progressBrieflyIdle=true;report();},800);
  setTimeout(()=>{state.busy=true;progress.style.display='block';state.progressRestarted=true;report();},1500);
 }
 if(state.assignments.length===(mode==='project-switch-first'?1:2)){
  if(mode.startsWith('project-switch'))history.replaceState({},'', '/g/project-b/project?mode='+mode);
  if(mode==='same-conversation')history.replaceState({},'', '/g/project-a/project/c/fixture-initial?mode='+mode);
  if(mode==='work'){const work=document.createElement('button');work.type='button';work.textContent='Work';work.setAttribute('aria-pressed','true');document.querySelector('form,#fallback-composer').append(work);}
 }
 report();
};
const plus=document.querySelector('#composer-plus-btn');
if(plus)plus.onclick=()=>plus.setAttribute('aria-expanded',String(plus.getAttribute('aria-expanded')!=='true'));
document.querySelector('#unrelated-plus')?.addEventListener('click',()=>{state.genericClicks++;report();});
document.addEventListener('keydown',e=>{if(e.key==='Escape')plus?.setAttribute('aria-expanded','false');});
if(mode==='plus-focus-race')plus.addEventListener('focus',()=>queueMicrotask(()=>{send.focus();report();}),{once:true});
if(mode==='plus-boundary-focus'){
 const rect=plus.getBoundingClientRect.bind(plus);let triggered=false;
 plus.getBoundingClientRect=()=>{const value=rect();if(!triggered&&document.activeElement===plus){triggered=true;queueMicrotask(()=>{send.focus();report();});}return value;};
}
if(mode==='prompt-fallback'||mode==='contenteditable-fallback'){const exec=document.execCommand.bind(document);document.execCommand=(command,...args)=>{if(command==='insertText'){state.nativeInsertBlocked=(state.nativeInsertBlocked||0)+1;report();return false;}return exec(command,...args);};}
if(mode==='prompt-handler-switch')editor.addEventListener('input',()=>{if(state.assignments.length===2){history.replaceState({},'', '/g/project-b/project?mode='+mode);queueMicrotask(()=>{state.stagedPromptLength=editor.value.length;report();});}});
if(mode==='prompt-focus-switch'){const focus=editor.focus.bind(editor);editor.focus=(...args)=>{focus(...args);if(state.assignments.length===2){history.replaceState({},'', '/g/project-b/project?mode='+mode);report();}};}
if(mode==='prompt-input-switch')window.addEventListener('beforeinput',event=>{if(event.target===editor&&state.assignments.length===2){history.replaceState({},'', '/g/project-b/project?mode='+mode);report();}},true);
if(mode==='focus-recovery')send.addEventListener('focus',()=>queueMicrotask(()=>{state.focusRecoveries++;editor.focus();report();}),{once:true});
if(mode==='readiness-recovery')send.addEventListener('focus',busy,{once:true});
function commit(){
 state.sends++;state.sentWhileBusy=state.busy;state.sentUrl=location.href;state.sentFiles=uploads.map(f=>imageMode&&!incompleteImageMode&&!genericOrdinaryMode?state.displayedName:f.name);report();
 const prompt=editor.value;const stop=document.createElement('button');stop.type='button';stop.dataset.testid='stop-button';stop.textContent='Stop';document.querySelector('form,#fallback-composer').append(stop);
 setTimeout(()=>{
  const user=document.createElement('article');user.dataset.testid='conversation-turn-0';user.dataset.turn='user';const message=document.createElement('div');message.dataset.messageAuthorRole='user';message.dataset.messageId='attachment-user';message.textContent=prompt;user.append(message);
  for(const file of uploads){const chip=document.createElement('div');chip.dataset.testid='attachment-chip';chip.textContent=imageMode&&!incompleteImageMode&&!genericOrdinaryMode?state.displayedName:file.name;user.append(chip);}document.querySelector('#turns').append(user);
  editor.value='';document.querySelector('#chips').replaceChildren();stop.remove();history.replaceState({},'', '/c/fixture-'+mode);
  const answer=document.createElement('article');answer.dataset.testid='conversation-turn-1';answer.dataset.turn='assistant';answer.innerHTML='<div data-message-author-role="assistant" data-message-id="fixture-answer"><div class="markdown"><p>ORACLE_ATTACHMENT_CLI_OK</p></div></div><button type="button" data-testid="copy-turn-action-button">Copy</button>';answer.querySelector('button').onclick=()=>navigator.clipboard.writeText('ORACLE_ATTACHMENT_CLI_OK');document.querySelector('#turns').append(answer);report();
 },1800);
}
send.onclick=commit;send.onkeydown=e=>{if(e.key==='Enter')state.sendKeys.push(e.type);};
editor.onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();state.editorEnters++;commit();}};
editor.addEventListener('input',()=>{state.stagedPromptLength=editor.value.length;report();});
document.querySelector('form,#fallback-composer').onsubmit=e=>e.preventDefault();
if(mode==='assignment-switch'){
 const OriginalFile=window.File;let triggered=false;
 window.File=class extends OriginalFile{constructor(...args){super(...args);if(!triggered){triggered=true;history.replaceState({},'', '/g/project-b/project?mode='+mode);report();}}};
}
if(mode==='native-assignment-switch'){
 let triggered=false;const move=event=>{if(!triggered&&event.target===document.querySelector('#upload')){triggered=true;history.replaceState({},'', '/g/project-b/project?mode='+mode);report();}};
 window.addEventListener('input',move,true);window.addEventListener('change',move,true);
}
if(mode==='dispatch-switch'){
 const getStyle=window.getComputedStyle.bind(window);let triggered=false;
 window.getComputedStyle=(node,...args)=>{const result=getStyle(node,...args);if(!triggered&&node===send&&document.activeElement===send&&editor.value){triggered=true;queueMicrotask(()=>{history.replaceState({},'', '/g/project-b/project?mode='+mode);report();});}return result;};
}
if(mode==='generic-plus-switch'){
 const query=document.querySelector.bind(document);let triggered=false;
 document.querySelector=selector=>{const found=query(selector);if(!triggered&&selector==='#composer-plus-btn'){triggered=true;setTimeout(()=>{history.replaceState({},'', '/g/project-b/project?mode='+mode);report();},50);}return found;};
}
report();
</script>`;
const server = http.createServer(async (req, res) => {
  if (req.url.startsWith("/events/")) {
    let body = "";
    for await (const chunk of req) body += chunk;
    observations.set(req.url.slice(8), JSON.parse(body));
    res.end("ok");
    return;
  }
  const mode = new URL(req.url, "http://localhost").searchParams.get("mode") ?? "warmup";
  res.setHeader("content-type", "text/html");
  res.end(page(mode));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const launch = async (profile) => {
  await fs.mkdir(profile, { recursive: true });
  const chrome = new Launcher({
    chromePath,
    userDataDir: profile,
    handleSIGINT: false,
    chromeFlags: [
      "--headless=new",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--no-proxy-server",
      "--host-resolver-rules=MAP oracle-synthetic.test 127.0.0.1",
    ],
  });
  await chrome.launch();
  return chrome;
};
async function interceptHomepage(port, profile) {
  let version;
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    try {
      version = await fetch(`http://127.0.0.1:${port}/json/version`, {
        signal: AbortSignal.timeout(200),
      }).then((r) => r.json());
      break;
    } catch {}
    await pause(10);
  }
  assert.ok(version?.webSocketDebuggerUrl, "local CLI did not expose Chrome");
  const client = await CDP({ target: version.webSocketDebuggerUrl });
  const targets = await client.Target.getTargets();
  assert.ok(
    targets.targetInfos
      .filter((t) => t.type === "page")
      .every((t) => !t.url || t.url === "about:blank" || t.url === "chrome://newtab/"),
    "interception must precede homepage navigation",
  );
  let error;
  client.on("Target.attachedToTarget", ({ sessionId, targetInfo }) => {
    if (targetInfo.type !== "page") return;
    void (async () => {
      await client.send(
        "Fetch.enable",
        { patterns: [{ urlPattern: "https://chatgpt.com/*", requestStage: "Request" }] },
        sessionId,
      );
      await client.send("Runtime.runIfWaitingForDebugger", {}, sessionId);
    })().catch((cause) => {
      error = cause;
    });
  });
  client.on("Fetch.requestPaused", (event, sessionId) => {
    const auth = new URL(event.request.url).pathname === "/api/auth/session";
    void client
      .send(
        "Fetch.fulfillRequest",
        {
          requestId: event.requestId,
          responseCode: 200,
          responseHeaders: [
            { name: "Content-Type", value: auth ? "application/json" : "text/html" },
          ],
          body: Buffer.from(
            auth ? JSON.stringify({ user: { name: "Synthetic" } }) : page("warmup"),
          ).toString("base64"),
        },
        sessionId,
      )
      .catch((cause) => {
        error = cause;
      });
  });
  await client.Target.setAutoAttach({
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
    filter: [{ type: "page", exclude: false }, { exclude: true }],
  });
  return { client, profile, check: () => assert.equal(error, undefined) };
}
const remote = await launch(path.join(root, "remote-profile"));
const results = [];
const cases = [
  ...(baseline ? [{ mode: "project-switch", route: "remote", baseline: true }] : []),
  ...[
    "normal",
    "project-switch",
    "project-switch-first",
    "dispatch-switch",
    "assignment-switch",
    "localized-work",
    "machine-work",
    "localized-chat",
    "plus-focus-race",
    "plus-boundary-focus",
    "prompt-focus-switch",
    "prompt-input-switch",
    "prompt-handler-switch",
    "file-handler-switch",
    "prompt-fallback",
    "contenteditable",
    "contenteditable-fallback",
    "work",
    "missing-send",
    "same-conversation",
    "focus-recovery",
    "readiness-recovery",
  ].map((mode) => ({ mode, route: mode.startsWith("plus-") ? "local" : "remote" })),
  { mode: "normal", route: "local" },
  { mode: "generic-plus", route: "local" },
  { mode: "generic-plus-switch", route: "local" },
  { mode: "native-assignment-switch", route: "local" },
  { mode: "native-file-handler-switch", route: "local" },
  ...Array.from(imageCases).map((mode) => ({ mode, route: "remote" })),
  { mode: "image-fast-webp", route: "local" },
];
try {
  const selectedCase = option("--case");
  const selectedCases = cases.filter((run) => !selectedCase || run.mode === selectedCase);
  assert.ok(selectedCases.length, "Unknown proof case");
  for (const run of selectedCases) {
    const name = `${run.baseline ? "baseline" : "candidate"}-${run.route}-${run.mode}`;
    const home = path.join(root, name);
    await fs.mkdir(home);
    observations.delete(run.mode);
    let interceptor;
    let attaching;
    let child;
    let finished = false;
    const initialPath =
      run.mode === "same-conversation" ? "/c/fixture-initial" : "/g/project-a/project";
    const caseFiles = literalImageCases.has(run.mode)
      ? [literalImageFile(run.mode)]
      : imageCases.has(run.mode)
        ? [files[0]]
        : files;
    const hostname = run.mode === "image-insecure-http" ? "oracle-synthetic.test" : "127.0.0.1";
    const args = [
      run.baseline ? baseline : (option("--cli") ?? path.join(repo, "dist/bin/oracle-cli.js")),
      "--engine",
      "browser",
      "--model",
      "gpt-5.5",
      "--browser-model-strategy",
      "ignore",
      "--browser-keep-browser",
      "--chatgpt-url",
      `http://${hostname}:${server.address().port}${initialPath}?mode=${run.mode}`,
      "--browser-timeout",
      "25s",
      "--browser-input-timeout",
      "15s",
      "--browser-attachment-timeout",
      "6s",
      "--browser-archive",
      "never",
      "--browser-attachments",
      "always",
      "--file",
      // POSIX backslashes are valid in matched file names. The CLI treats an
      // explicit backslash in a --file argument as glob syntax; expand this
      // one synthetic filename through an unambiguous wildcard instead.
      ...caseFiles.map((f) =>
        path.join(root, run.mode.includes("-backslash-") ? "camera*first.png" : f),
      ),
      "--prompt",
      "Read the synthetic attachments and return the fixture marker.",
      "--no-notify",
      "--wait",
      "--verbose",
    ];
    if (run.route === "remote") args.push("--remote-chrome", `127.0.0.1:${remote.port}`);
    else {
      const profile = path.join(home, "profile");
      const primer = await launch(profile);
      await Promise.resolve(primer.kill());
      const reservation = net.createServer();
      await new Promise((resolve) => reservation.listen(0, "127.0.0.1", resolve));
      const port = reservation.address().port;
      await new Promise((resolve) => reservation.close(resolve));
      args.push(
        "--browser-manual-login",
        "--browser-manual-login-profile-dir",
        profile,
        "--browser-headless",
        "--browser-port",
        String(port),
        "--browser-chrome-path",
        chromePath,
      );
      attaching = interceptHomepage(port, profile);
      attaching.catch(() => {});
    }
    let output = "";
    let timer;
    let force;
    const done = new Promise((resolve, reject) => {
      child = spawn(process.execPath, args, {
        cwd: repo,
        env: { ...process.env, ORACLE_HOME_DIR: home, ORACLE_CHROME_NO_SANDBOX: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout.on("data", (d) => {
        output += d;
      });
      child.stderr.on("data", (d) => {
        output += d;
      });
      timer = setTimeout(() => {
        child.kill("SIGTERM");
        force = setTimeout(() => child.kill("SIGKILL"), 2000);
      }, 55000);
      child.once("error", reject);
      child.once("exit", (code) => {
        finished = true;
        clearTimeout(timer);
        clearTimeout(force);
        resolve(code);
      });
    });
    done.catch(() => {});
    try {
      if (attaching) interceptor = await attaching;
      const code = await done;
      interceptor?.check();
      if (captures) {
        await fs.mkdir(captures, { recursive: true });
        await fs.writeFile(path.join(captures, name + ".log"), output);
      }
      const state = observations.get(run.mode);
      assert.ok(state, output);
      const refused =
        !run.baseline &&
        [
          "project-switch",
          "project-switch-first",
          "dispatch-switch",
          "assignment-switch",
          "native-assignment-switch",
          "localized-work",
          "machine-work",
          "plus-focus-race",
          "plus-boundary-focus",
          "prompt-focus-switch",
          "prompt-input-switch",
          "prompt-handler-switch",
          "file-handler-switch",
          "native-file-handler-switch",
          "generic-plus-switch",
          "work",
          "missing-send",
          "image-gap-replacement",
          "image-pre-source-ambiguity",
          "image-pre-source-attribute-ambiguity",
          "image-pre-source-role-transient",
          "image-literal-image-truncated-webp",
          "image-pre-source-attribute-editor-entry",
          "image-supported-role-cleared-detachment",
          "image-literal-image-stem-webp",
          "image-pre-source-scope-ambiguity",
          "image-pre-source-scope-editor-entry",
          "image-literal-image-stemtruncated-webp",
          "image-literal-action-alias-ui-colon-extra-webp",
          "image-named-abbrev-collision-prefix-webp",
          "image-named-abbrev-collision-prefix-wrong",
          "image-idle-source-gap",
          "image-generic-source-noun-webp",
          "image-generic-source-owned-truncated-wrong",
          "image-named-abbrev-noun-stem-webp",
          "image-generic-source-truncated-named-webp",
          "image-generic-source-noun-replacement-webp",
          "image-generic-source-noun-reversion-webp",
          "image-generic-source-gap",
          "image-generic-source-no-name",
          "image-named-generic-webp",
          "image-named-generic-named-webp",
          "image-named-generic-replacement-webp",
          "image-named-abbrev-truncated-webp",
          "image-named-abbrev-noun-named-webp",
          "image-named-abbrev-truncated-replacement-webp",
          "image-generic-progress-late-owner-replacement-webp",
          "image-retained-owner-abbrev-webp",
          "image-retained-owner-abbrev-replacement-webp",
          "image-retained-owner-abbrev-restored-webp",
          "image-retained-alias-abbrev-webp",
          "image-retained-alias-wrong-abbrev",
          "image-retained-alias-replacement-abbrev",
          "image-ordinary-sequence-wrong-stem",
          "image-ordinary-sequence-wrong-extension",
          "image-ordinary-sequence-generic",
          "image-ordinary-sequence-webp",
          "image-ordinary-sequence-replacement",
          "image-first-named-unrelated-truncated",
          "image-first-named-unrelated-stem",
          "image-initial-abbrev-chain-webp",
          "image-initial-abbrev-chain-replacement",
          "image-first-label-alias-gap",
          "image-first-label-unknown-gap",
          "image-first-label-unobservable-gap",
          "image-batch-optimized-aba",
          "image-batch-source-aba",
          "image-batch-first-unknown",
          "image-pre-source-same-batch-replacement",
          "image-pre-source-same-batch-ambiguity",
          "image-pre-source-editor-reparent",
          "image-pre-source-editor-wrapper-reparent",
          "image-pre-source-editor-attribute-entry",
          "image-named-abbrev-leading-webp",
          "image-named-abbrev-leading-wrong",
          "image-named-abbrev-leading-extension-only",
          "image-label-init-delayed-loss-webp",
          "image-label-init-delayed-reinsert-webp",
          "image-pre-source-hidden-replacement",
          "image-pre-source-existing-hidden",
          "image-literal-image-stripped-webp",
          "image-literal-backslash-stripped-webp",
          "image-literal-remove-ui-colon-stripped-webp",
          "image-literal-wrapper-ui-colon-ambiguous",
          "image-noun-attachment-webp",
          "image-label-init-loss-webp",
          "image-label-bound-loss-webp",
          "image-supported-extra-role",
          "image-supported-extra-named",
          "image-supported-transient-role",
          "image-supported-nested-detachment",
          "image-supported-root-scope-detachment",
          "image-supported-root-scope-cleared-detachment",
          "image-fallback-send-remount-replacement",
          "image-fallback-send-remount-editor-gap",
          "image-supported-nested-deep-detachment",
          "image-supported-scope-attribute-cleared",
          "image-supported-scope-attribute-changed",
          "image-supported-scope-attribute-japanese",
          "image-incomplete-direct-webp",
          "image-incomplete-replacement-webp",
          "image-incomplete-named-webp",
        ].includes(run.mode);
      assert.equal(code, refused ? 1 : 0, output);
      assert.equal(state.sends, refused ? 0 : 1, JSON.stringify(state));
      assert.equal(state.editorEnters, 0, JSON.stringify(state));
      assert.equal(state.genericClicks, 0, JSON.stringify(state));
      if (run.mode.endsWith("fallback")) assert.ok(state.nativeInsertBlocked > 0);
      if (run.mode.endsWith("file-handler-switch")) assert.equal(state.selectionAfterHandler, 0);
      if (run.baseline) assert.ok(state.sentUrl.includes("/project-b/"), JSON.stringify(state));
      else if (!refused) {
        assert.equal(state.sentWhileBusy, false, JSON.stringify(state));
        assert.equal(state.sendKeys.length, 1, JSON.stringify(state));
        assert.match(output, /ORACLE_ATTACHMENT_CLI_OK/);
      }
      // These same-batch physical replacements can be refused even before
      // completion polling sees it. Both errors must still have exact
      // assignment, replacement fixture evidence, no staging and Send=0.
      if (
        refused &&
        (run.mode === "image-pre-source-same-batch-replacement" ||
          run.mode === "image-pre-source-editor-attribute-entry")
      ) {
        assert.match(
          output,
          /Attachments did not finish uploading before timeout|Attachment did not appear in ChatGPT composer/,
        );
      } else if (refused)
        assert.match(
          output,
          run.mode === "image-gap-replacement" ||
            run.mode === "image-pre-source-ambiguity" ||
            run.mode === "image-pre-source-attribute-ambiguity" ||
            run.mode === "image-pre-source-role-transient" ||
            run.mode === "image-literal-image-truncated-webp" ||
            run.mode === "image-pre-source-attribute-editor-entry" ||
            run.mode === "image-supported-role-cleared-detachment" ||
            run.mode === "image-literal-image-stem-webp" ||
            run.mode === "image-pre-source-scope-ambiguity" ||
            run.mode === "image-pre-source-scope-editor-entry" ||
            run.mode === "image-literal-image-stemtruncated-webp" ||
            run.mode === "image-literal-action-alias-ui-colon-extra-webp" ||
            run.mode === "image-named-abbrev-collision-prefix-webp" ||
            run.mode === "image-named-abbrev-collision-prefix-wrong" ||
            run.mode === "image-idle-source-gap" ||
            run.mode === "image-generic-source-noun-webp" ||
            run.mode === "image-generic-source-owned-truncated-wrong" ||
            run.mode === "image-named-abbrev-noun-stem-webp" ||
            run.mode === "image-generic-source-truncated-named-webp" ||
            run.mode === "image-generic-source-noun-replacement-webp" ||
            run.mode === "image-generic-source-noun-reversion-webp" ||
            run.mode === "image-generic-source-gap" ||
            run.mode === "image-generic-source-no-name" ||
            run.mode === "image-named-generic-webp" ||
            run.mode === "image-named-generic-named-webp" ||
            run.mode === "image-named-generic-replacement-webp" ||
            run.mode === "image-named-abbrev-truncated-webp" ||
            run.mode === "image-named-abbrev-noun-named-webp" ||
            run.mode === "image-named-abbrev-truncated-replacement-webp" ||
            run.mode === "image-generic-progress-late-owner-replacement-webp" ||
            run.mode === "image-retained-owner-abbrev-webp" ||
            run.mode === "image-retained-owner-abbrev-replacement-webp" ||
            run.mode === "image-retained-owner-abbrev-restored-webp" ||
            run.mode === "image-retained-alias-abbrev-webp" ||
            run.mode === "image-retained-alias-wrong-abbrev" ||
            run.mode === "image-retained-alias-replacement-abbrev" ||
            run.mode === "image-ordinary-sequence-wrong-stem" ||
            run.mode === "image-ordinary-sequence-wrong-extension" ||
            run.mode === "image-ordinary-sequence-generic" ||
            run.mode === "image-ordinary-sequence-webp" ||
            run.mode === "image-ordinary-sequence-replacement" ||
            run.mode === "image-first-named-unrelated-truncated" ||
            run.mode === "image-first-named-unrelated-stem" ||
            run.mode === "image-initial-abbrev-chain-webp" ||
            run.mode === "image-initial-abbrev-chain-replacement" ||
            run.mode === "image-first-label-alias-gap" ||
            run.mode === "image-first-label-unknown-gap" ||
            run.mode === "image-first-label-unobservable-gap" ||
            run.mode === "image-batch-optimized-aba" ||
            run.mode === "image-batch-source-aba" ||
            run.mode === "image-batch-first-unknown" ||
            run.mode === "image-pre-source-same-batch-ambiguity" ||
            run.mode === "image-pre-source-editor-reparent" ||
            run.mode === "image-pre-source-editor-wrapper-reparent" ||
            run.mode === "image-named-abbrev-leading-webp" ||
            run.mode === "image-named-abbrev-leading-wrong" ||
            run.mode === "image-named-abbrev-leading-extension-only" ||
            run.mode === "image-label-init-delayed-loss-webp" ||
            run.mode === "image-label-init-delayed-reinsert-webp" ||
            run.mode === "image-pre-source-hidden-replacement" ||
            run.mode === "image-pre-source-existing-hidden" ||
            run.mode === "image-literal-image-stripped-webp" ||
            run.mode === "image-literal-backslash-stripped-webp" ||
            run.mode === "image-literal-remove-ui-colon-stripped-webp" ||
            run.mode === "image-literal-wrapper-ui-colon-ambiguous" ||
            run.mode === "image-noun-attachment-webp" ||
            run.mode === "image-label-init-loss-webp" ||
            run.mode === "image-label-bound-loss-webp" ||
            run.mode === "image-supported-extra-role" ||
            run.mode === "image-supported-extra-named" ||
            run.mode === "image-supported-transient-role" ||
            run.mode === "image-supported-nested-detachment" ||
            run.mode === "image-supported-root-scope-detachment" ||
            run.mode === "image-supported-root-scope-cleared-detachment" ||
            run.mode === "image-fallback-send-remount-replacement" ||
            run.mode === "image-fallback-send-remount-editor-gap" ||
            run.mode === "image-supported-nested-deep-detachment" ||
            run.mode === "image-supported-scope-attribute-cleared" ||
            run.mode === "image-supported-scope-attribute-changed" ||
            run.mode === "image-supported-scope-attribute-japanese" ||
            run.mode === "image-incomplete-direct-webp" ||
            run.mode === "image-incomplete-replacement-webp" ||
            run.mode === "image-incomplete-named-webp"
            ? /Attachments did not finish uploading before timeout/
            : run.mode === "missing-send"
              ? /exact ready send button/
              : run.mode.startsWith("plus-")
                ? /Attachment menu focus changed/
                : /navigated to Work or another ChatGPT context|Work mode/,
        );
      if (refused && !["missing-send", "dispatch-switch"].includes(run.mode))
        assert.equal(state.stagedPromptLength ?? 0, 0);
      for (const name of caseFiles) {
        const assigned = state.assignments.filter((f) => f.name === name);
        const expected =
          [
            "generic-plus-switch",
            "assignment-switch",
            "native-assignment-switch",
            "localized-work",
            "machine-work",
            "file-handler-switch",
            "native-file-handler-switch",
            "plus-focus-race",
            "plus-boundary-focus",
          ].includes(run.mode) ||
          (run.mode === "project-switch-first" && name === files[1])
            ? 0
            : 1;
        assert.equal(assigned.length, expected, JSON.stringify(state));
        if (expected) assert.deepEqual(Buffer.from(assigned[0].bytes), png);
      }
      const sessions = await fs.readdir(path.join(home, "sessions"));
      assert.equal(sessions.length, 1);
      const meta = JSON.parse(
        await fs.readFile(path.join(home, "sessions", sessions[0], "meta.json"), "utf8"),
      );
      assert.equal(meta.status, refused ? "error" : "completed");
      if (imageCases.has(run.mode)) {
        assert.equal(state.assignments.length, 1);
        if (run.mode === "image-fast-webp" || run.mode === "image-send-remount") {
          if (run.mode === "image-send-remount") {
            assert.equal(state.sendTemporarilyMissing, true);
            assert.equal(state.sendRemounted, true);
          }
          assert.deepEqual(state.labels, ["first.png", "first(1).webp"]);
          assert.deepEqual(state.sentFiles, ["first(1).webp"]);
          assert.match(output, /Verified image optimization/);
        } else if (run.mode === "image-collision") {
          assert.deepEqual(state.sentFiles, ["first(1).png"]);
          assert.doesNotMatch(output, /Verified image optimization/);
        } else if (run.mode === "image-gap-replacement") {
          assert.deepEqual(state.labels, ["first.png", "<empty>", "first.png", "first.webp"]);
          assert.equal(state.sends, 0);
        } else if (run.mode === "image-pre-source-ambiguity") {
          assert.deepEqual(state.labels, [
            "first.png",
            "first.png",
            "<assigned-control-removed>",
            "first.webp",
          ]);
          assert.equal(state.sends, 0);
        } else if (run.mode === "image-idle-source-gap") {
          assert.equal(state.initialSourceIdle, true);
          assert.equal(state.replacementProgress, true);
          assert.deepEqual(state.labels, ["first.png", "<empty>", "first.png", "first.webp"]);
          assert.equal(state.sends, 0);
        } else if (run.mode === "image-idle-source-success") {
          assert.equal(state.initialSourceIdle, true);
          assert.equal(state.sameSourceProgress, true);
          assert.deepEqual(state.labels, ["first.png", "first.webp"]);
          assert.deepEqual(state.sentFiles, ["first.webp"]);
          assert.match(output, /Verified image optimization/);
        } else if (run.mode.startsWith("image-generic-source-owned-truncated-")) {
          assert.equal(state.genericPriorOwnerConfirmed, true);
          assert.equal(state.genericPriorFileListEmpty, true);
          assert.equal(state.genericBeforeConfirmation, false);
          assert.deepEqual(state.labels, ["<generic>", refused ? "unrelated…png" : "fi…png"]);
          if (refused) assert.equal(state.sends, 0);
          else {
            assert.equal(state.sends, 1);
            assert.deepEqual(state.sentFiles, ["first.png"]);
            assert.doesNotMatch(output, /Verified image optimization/);
          }
        } else if (
          run.mode.startsWith("image-generic-source-") &&
          (run.mode.includes("-noun-") || run.mode.includes("-truncated-"))
        ) {
          assert.equal(state.genericBeforeConfirmation, true);
          const label = run.mode.includes("-noun-") ? "attachment first.png" : "fi…png";
          if (!run.mode.endsWith("-reversion-webp"))
            assert.equal(state.genericOrdinaryReceiptConfirmed, true);
          if (refused) {
            assert.equal(state.sends, 0);
            assert.deepEqual(
              state.labels,
              run.mode.endsWith("-replacement-webp")
                ? ["<generic>", label, "<empty>", "first.png", "first.webp"]
                : run.mode.endsWith("-named-webp")
                  ? ["<generic>", label, "first.png", "first.webp"]
                  : run.mode.endsWith("-reversion-webp")
                    ? ["<generic>", label, "<generic>", "first.webp"]
                    : ["<generic>", label, "first.webp"],
            );
          } else {
            assert.deepEqual(state.labels, ["<generic>", label]);
            assert.deepEqual(state.sentFiles, ["first.png"]);
            assert.doesNotMatch(output, /Verified image optimization/);
          }
        } else if (run.mode.startsWith("image-first-named-")) {
          assert.equal(state.firstNamedOwnerConfirmed, true);
          assert.deepEqual(state.labels, [
            "first.png",
            run.mode.endsWith("-stem")
              ? "unrelated"
              : run.mode.includes("-unrelated-")
                ? "unrelated…png"
                : "fi…png",
          ]);
          if (refused) assert.equal(state.sends, 0);
          else {
            assert.deepEqual(state.sentFiles, ["first.png"]);
            assert.doesNotMatch(output, /Verified image optimization/);
          }
        } else if (run.mode.startsWith("image-initial-abbrev-chain-")) {
          assert.equal(state.incompleteReceiptConfirmed, true);
          assert.equal(state.abbrevOwnerAfterAlias, true);
          const named = run.mode.endsWith("-alias") ? "first(1).png" : "first.png";
          const label = run.mode.endsWith("-alias")
            ? "attachment first(1).png"
            : "attachment first.png";
          assert.deepEqual(
            state.labels,
            run.mode.endsWith("-replacement")
              ? ["fi…png", named, "<empty>", label]
              : run.mode.endsWith("-webp")
                ? ["fi…png", named, label, "first.webp"]
                : ["fi…png", named, label],
          );
          if (refused) assert.equal(state.sends, 0);
          else {
            assert.deepEqual(state.sentFiles, ["first.png"]);
            assert.doesNotMatch(output, /Verified image optimization/);
          }
        } else if (run.mode.startsWith("image-ordinary-sequence-")) {
          assert.equal(state.sequenceOwnerConfirmed, true);
          assert.equal(state.sequenceOwnerAfterFirst, true);
          const first = run.mode.endsWith("-truncated") ? "fi…png" : "first";
          const second = run.mode.endsWith("-collision-noun")
            ? "attachment first(1).png"
            : run.mode.endsWith("-ellipsis")
              ? "fi…png"
              : run.mode.endsWith("-wrong-stem")
                ? "unrelated"
                : run.mode.endsWith("-wrong-extension")
                  ? "fi…jpg"
                  : run.mode.endsWith("-generic")
                    ? "<generic>"
                    : "attachment first.png";
          assert.deepEqual(
            state.labels,
            run.mode.endsWith("-replacement")
              ? ["first.png", first, "<empty>", second]
              : run.mode.endsWith("-webp")
                ? ["first.png", first, second, "first.webp"]
                : ["first.png", first, second],
          );
          if (refused) assert.equal(state.sends, 0);
          else {
            assert.deepEqual(state.sentFiles, ["first.png"]);
            assert.doesNotMatch(output, /Verified image optimization/);
          }
        } else if (run.mode.startsWith("image-retained-alias-")) {
          assert.equal(state.priorAliasOwnerConfirmed, true);
          assert.equal(state.intermediateAlias, true);
          assert.equal(state.ownerAfterAlias, !run.mode.includes("-wrong-"));
          if (refused) {
            assert.deepEqual(
              state.labels,
              run.mode.includes("-wrong-")
                ? ["first.png", "first-copy.png", "attachment first(1).png"]
                : run.mode.includes("-replacement-")
                  ? ["first.png", "first(1).png", "<empty>", "attachment first(1).png"]
                  : ["first.png", "first(1).png", "attachment first(1).png", "first(1).webp"],
            );
            assert.equal(state.sends, 0);
          } else if (run.mode === "image-retained-alias-webp") {
            assert.deepEqual(state.labels, ["first.png", "first(1).png", "first(1).webp"]);
            assert.deepEqual(state.sentFiles, ["first(1).webp"]);
            assert.match(output, /Verified image optimization/);
          } else {
            assert.deepEqual(
              state.labels,
              run.mode === "image-retained-alias-ordinary"
                ? ["first.png", "first(1).png"]
                : [
                    "first.png",
                    "first(1).png",
                    run.mode.includes("-generic-") ? "<generic>" : "attachment first(1).png",
                  ],
            );
            assert.deepEqual(state.sentFiles, ["first(1).png"]);
            assert.doesNotMatch(output, /Verified image optimization/);
          }
        } else if (run.mode.startsWith("image-retained-owner-")) {
          assert.equal(state.priorNamedOwnerConfirmed, true);
          assert.equal(state.relabelAfterOwner, true);
          const downgrade = run.mode.includes("-generic-") ? "<generic>" : "attachment first.png";
          if (refused) {
            assert.deepEqual(
              state.labels,
              run.mode.endsWith("-replacement-webp")
                ? ["first.png", downgrade, "<empty>", "first.png", "first.webp"]
                : run.mode.endsWith("-restored-webp")
                  ? ["first.png", downgrade, "first.png", "first.webp"]
                  : ["first.png", downgrade, "first.webp"],
            );
            assert.equal(state.sends, 0);
          } else {
            assert.deepEqual(state.labels, ["first.png", downgrade]);
            assert.deepEqual(state.sentFiles, ["first.png"]);
            assert.doesNotMatch(output, /Verified image optimization/);
          }
        } else if (run.mode.startsWith("image-generic-progress-late-owner-")) {
          assert.equal(state.namedProgressBeforeOwner, true);
          assert.equal(state.progressStoppedBeforeOwner, true);
          assert.equal(state.lateOwnerConfirmed, true);
          if (refused) {
            assert.deepEqual(state.labels, [
              "<generic>",
              "first.png",
              "<empty>",
              "first.png",
              "first.webp",
            ]);
            assert.equal(state.sends, 0);
          } else {
            assert.deepEqual(state.labels, ["<generic>", "first.png", "first.webp"]);
            assert.deepEqual(state.sentFiles, ["first.webp"]);
            assert.match(output, /Verified image optimization/);
          }
        } else if (run.mode.startsWith("image-named-abbrev-leading-")) {
          const label = run.mode.endsWith("-wrong")
            ? "…bogus.png"
            : run.mode.endsWith("-alias")
              ? "…rst(1).png"
              : run.mode.endsWith("-extension-only")
                ? "….png"
                : "…rst.png";
          assert.equal(state.namedBeforeConfirmation, true);
          assert.deepEqual(
            state.labels,
            run.mode.endsWith("-webp") ? ["first.png", label, "first.webp"] : ["first.png", label],
          );
          if (refused) assert.equal(state.sends, 0);
          else {
            assert.equal(state.namedGenericOwnerConfirmed, true);
            assert.deepEqual(state.sentFiles, ["first.png"]);
            assert.doesNotMatch(output, /Verified image optimization/);
          }
        } else if (run.mode.startsWith("image-named-abbrev-collision-prefix-")) {
          const label = run.mode.endsWith("-wrong")
            ? "other(1)…"
            : run.mode.endsWith("-partial-extension")
              ? "first(1).p…"
              : "first(1)…";
          assert.equal(state.namedBeforeConfirmation, true);
          assert.deepEqual(
            state.labels,
            run.mode.endsWith("-webp") ? ["first.png", label, "first.webp"] : ["first.png", label],
          );
          if (refused) assert.equal(state.sends, 0);
          else {
            assert.equal(state.namedGenericOwnerConfirmed, true);
            assert.equal(state.sends, 1);
            assert.deepEqual(state.sentFiles, ["first.png"]);
            assert.doesNotMatch(output, /Verified image optimization/);
          }
        } else if (
          run.mode.startsWith("image-named-generic-") ||
          run.mode.startsWith("image-named-abbrev-")
        ) {
          const downgrade = run.mode.startsWith("image-named-abbrev-")
            ? run.mode.includes("-truncated-")
              ? "fi…png"
              : run.mode.includes("-noun-") &&
                  (run.mode.includes("-stem-") || run.mode.endsWith("-stem"))
                ? run.mode.endsWith("-alias")
                  ? "attachment first(1)"
                  : "attachment first"
                : run.mode.includes("-stem-")
                  ? "first"
                  : "attachment first.png"
            : "<generic>";
          assert.equal(state.namedBeforeConfirmation, true);
          assert.equal(state.namedGenericOwnerConfirmed, true);
          if (refused) {
            assert.deepEqual(
              state.labels,
              run.mode.endsWith("-replacement-webp")
                ? ["first.png", downgrade, "<empty>", "first.png", "first.webp"]
                : run.mode.endsWith("-named-webp")
                  ? ["first.png", downgrade, "first.png", "first.webp"]
                  : ["first.png", downgrade, "first.webp"],
            );
            assert.equal(state.sends, 0);
          } else {
            assert.deepEqual(state.labels, ["first.png", downgrade]);
            assert.deepEqual(state.sentFiles, ["first.png"]);
            assert.doesNotMatch(output, /Verified image optimization/);
          }
        } else if (run.mode === "image-generic-source-gap") {
          assert.equal(state.genericReceiptConfirmed, true);
          assert.deepEqual(state.labels, ["<generic>", "<empty>", "first.png", "first.webp"]);
          assert.equal(state.sends, 0);
        } else if (run.mode === "image-generic-source-success") {
          assert.equal(state.genericReceiptConfirmed, true);
          assert.deepEqual(state.labels, ["<generic>", "first.png", "first.webp"]);
          assert.deepEqual(state.sentFiles, ["first.webp"]);
          assert.match(output, /Verified image optimization/);
        } else if (run.mode === "image-generic-source-ordinary") {
          assert.equal(state.genericReceiptConfirmed, true);
          assert.deepEqual(state.labels, ["<generic>"]);
          assert.deepEqual(state.sentFiles, ["first.png"]);
          assert.doesNotMatch(output, /Verified image optimization/);
        } else if (run.mode === "image-generic-source-no-name") {
          assert.equal(state.genericReceiptConfirmed, true);
          assert.deepEqual(state.labels, ["<generic>", "first.webp"]);
          assert.equal(state.sends, 0);
        } else if (
          run.mode === "image-first-label-alias-gap" ||
          run.mode === "image-first-label-unknown-gap" ||
          run.mode === "image-first-label-unobservable-gap"
        ) {
          assert.equal(state.firstLabelReceiptConfirmed, true);
          assert.deepEqual(state.labels, [
            run.mode.endsWith("unobservable-gap")
              ? "<unobservable>"
              : run.mode.endsWith("unknown-gap")
                ? "first-copy.png"
                : "first(1).png",
            "<empty>",
            "first.png",
            "first.webp",
          ]);
          assert.equal(state.sends, 0);
        } else if (run.mode === "image-first-label-alias-success") {
          assert.equal(state.firstLabelReceiptConfirmed, true);
          assert.deepEqual(state.labels, ["first(1).png", "first(2).webp"]);
          assert.deepEqual(state.sentFiles, ["first(2).webp"]);
          assert.match(output, /Verified image optimization/);
        } else if (run.mode === "image-first-label-alias-ordinary") {
          assert.equal(state.firstLabelReceiptConfirmed, true);
          assert.deepEqual(state.labels, ["first(1).png"]);
          assert.deepEqual(state.sentFiles, ["first(1).png"]);
          assert.doesNotMatch(output, /Verified image optimization/);
        } else if (run.mode === "image-first-label-unobservable-ordinary") {
          assert.equal(state.firstLabelReceiptConfirmed, true);
          assert.deepEqual(state.labels, ["<unobservable>"]);
          assert.deepEqual(state.sentFiles, ["first.png"]);
          assert.doesNotMatch(output, /Verified image optimization/);
        } else if (run.mode === "image-batch-optimized-aba") {
          assert.equal(state.batchedRelabels, true);
          assert.deepEqual(state.labels, [
            "first.png",
            "first.webp",
            "unrelated.png",
            "first.webp",
          ]);
          assert.equal(state.sends, 0);
        } else if (run.mode === "image-batch-source-aba") {
          assert.equal(state.batchedRelabels, true);
          assert.deepEqual(state.labels, ["first.png", "unrelated.png", "first.png", "first.webp"]);
          assert.equal(state.sends, 0);
        } else if (run.mode === "image-batch-compatible-alias") {
          assert.equal(state.batchedRelabels, true);
          assert.deepEqual(state.labels, ["first.png", "first(1).png", "first.png", "first.webp"]);
          assert.deepEqual(state.sentFiles, ["first.webp"]);
          assert.match(output, /Verified image optimization/);
        } else if (run.mode === "image-batch-first-unknown") {
          assert.deepEqual(state.labels, ["first-copy.png", "first.png", "first.webp"]);
          assert.equal(state.sends, 0);
        } else if (
          run.mode === "image-pre-source-same-batch-replacement" ||
          run.mode === "image-pre-source-same-batch-ambiguity"
        ) {
          assert.equal(state.sameBatchAmbiguous, true);
          assert.deepEqual(state.labels, [
            "first.png",
            "first.png",
            run.mode.endsWith("replacement") ? "<original-removed>" : "<duplicate-removed>",
            "first.webp",
          ]);
          assert.equal(state.sends, 0);
        } else if (run.mode === "image-pre-source-hidden-replacement") {
          assert.equal(state.initialHidden, true);
          assert.deepEqual(state.labels, [
            "first.png",
            "<hidden-removed>",
            "first.png",
            "first.webp",
          ]);
          assert.equal(state.sends, 0);
        } else if (run.mode === "image-pre-source-existing-hidden") {
          assert.equal(state.preExistingRevealed, true);
          assert.deepEqual(state.labels, ["first.png", "first.webp"]);
          assert.equal(state.sends, 0);
        } else if (run.mode === "image-pre-source-hidden-same") {
          assert.equal(state.initialHidden, true);
          assert.equal(state.sameHiddenRevealed, true);
          assert.deepEqual(state.labels, ["first.png", "first.webp"]);
          assert.deepEqual(state.sentFiles, ["first.webp"]);
          assert.match(output, /Verified image optimization/);
        } else if (run.mode === "image-pre-source-outside-batch") {
          assert.equal(state.outsideTransient, true);
          assert.deepEqual(state.labels, ["first.png", "first.webp"]);
          assert.deepEqual(state.sentFiles, ["first.webp"]);
          assert.match(output, /Verified image optimization/);
        } else if (
          run.mode.startsWith("image-literal-") &&
          (run.mode.includes("-stem-") ||
            run.mode.includes("-truncated-") ||
            run.mode.includes("-stemtruncated-"))
        ) {
          const initial = literalImageFile(run.mode);
          const stem = run.mode.includes("-stemtruncated-")
            ? initial.replace(/first\.png$/, "fi…st")
            : run.mode.includes("-truncated-")
              ? initial.replace(/first\.png$/, "fi…png")
              : initial.replace(/\.png$/, "");
          assert.equal(state.literalStemBeforeOwner, true);
          assert.equal(state.literalStemOwnerConfirmed, true);
          assert.deepEqual(
            state.labels,
            refused ? [initial, stem, initial.replace(/\.png$/, ".webp")] : [initial, stem],
          );
          if (refused) assert.equal(state.sends, 0);
          else {
            assert.deepEqual(state.sentFiles, [stem]);
            assert.doesNotMatch(output, /Verified image optimization/);
          }
        } else if (run.mode.startsWith("image-literal-")) {
          const initial = literalImageFile(run.mode);
          const final = run.mode.endsWith("-stripped-webp")
            ? run.mode.includes("-remove-")
              ? "bg.webp"
              : "first.webp"
            : run.mode.endsWith("-webp")
              ? initial.replace(/\.png$/, ".webp")
              : run.mode.endsWith("-collision")
                ? initial.replace(/\.png$/, "(1).png")
                : initial;
          assert.deepEqual(state.labels, final === initial ? [initial] : [initial, final]);
          if (run.mode.startsWith("image-literal-wrapper-")) {
            assert.equal(state.filenameWrapperLabel, initial);
            if (run.mode.endsWith("-ambiguous")) assert.equal(state.actualExtraRemove, true);
            else assert.equal(state.actualOwnerConfirmed, true);
          }
          if (run.mode.startsWith("image-literal-action-alias-")) {
            assert.equal(state.actualOwnerConfirmed, true);
            if (run.mode.endsWith("-extra-webp")) assert.equal(state.actualAliasExtraRemove, true);
          }
          if (run.mode.startsWith("image-literal-remove-"))
            assert.equal(state.actualOwnerConfirmed, true);
          if (refused) assert.equal(state.sends, 0);
          else {
            assert.deepEqual(state.sentFiles, [final]);
            if (final.endsWith(".webp")) assert.match(output, /Verified image optimization/);
            else assert.doesNotMatch(output, /Verified image optimization/);
          }
        } else if (run.mode.startsWith("image-noun-")) {
          assert.equal(state.incompleteReceiptConfirmed, true);
          const initial = run.mode.includes("-file-") ? "file first.png" : "attachment first.png";
          assert.deepEqual(state.labels, refused ? [initial, "first.webp"] : [initial]);
          if (refused) assert.equal(state.sends, 0);
          else {
            assert.deepEqual(state.sentFiles, ["first.png"]);
            assert.doesNotMatch(output, /Verified image optimization/);
          }
        } else if (run.mode.startsWith("image-pre-source-editor-")) {
          if (run.mode.startsWith("image-pre-source-editor-attribute-")) {
            assert.equal(state.editorBoundaryChangedInPlace, true);
            assert.equal(state.editorBoundaryFinal, run.mode.endsWith("-exit") ? "false" : "true");
          } else if (run.mode.endsWith("-wrapper-reparent"))
            assert.equal(state.reparentedOriginalWrapperInEditor, true);
          else assert.equal(state.reparentedOriginalInEditor, true);
          assert.deepEqual(state.labels, ["first.png", "first.png", "first.webp"]);
          if (refused) assert.equal(state.sends, 0);
          else {
            assert.deepEqual(state.sentFiles, ["first.webp"]);
            assert.match(output, /Verified image optimization/);
          }
        } else if (run.mode.startsWith("image-label-init-delayed-")) {
          assert.equal(state.initialMountUnlabelled, true);
          assert.equal(state.delayedInitialLabel, true);
          assert.equal(state.delayedLabelOwnerConfirmed, true);
          if (run.mode.endsWith("-reinsert-webp"))
            assert.equal(state.unlabelledMountInterrupted, true);
          assert.deepEqual(
            state.labels,
            run.mode.endsWith("-loss-webp")
              ? ["first.png", "first.png", "first.webp"]
              : ["first.png", "first.webp"],
          );
          if (refused) assert.equal(state.sends, 0);
          else {
            assert.deepEqual(state.sentFiles, ["first.webp"]);
            assert.match(output, /Verified image optimization/);
          }
        } else if (run.mode.startsWith("image-label-")) {
          assert.deepEqual(
            state.labels,
            refused ? ["first.png", "first.png", "first.webp"] : ["first.png", "first.webp"],
          );
          if (refused) assert.equal(state.sends, 0);
          else {
            assert.deepEqual(state.sentFiles, ["first.webp"]);
            assert.match(output, /Verified image optimization/);
          }
        } else if (run.mode.startsWith("image-pre-source-scope-")) {
          assert.equal(state.scopeCandidateInitiallyNamed, true);
          assert.equal(state.scopeOnlyTransient, true);
          assert.equal(state.scopeCandidateStillConnected, true);
          if (run.mode.includes("-scope-editor-")) assert.equal(state.scopeEditorChanged, true);
          assert.deepEqual(state.labels, ["first.png", "first.webp"]);
          if (refused) assert.equal(state.sends, 0);
          else {
            assert.deepEqual(state.sentFiles, ["first.webp"]);
            assert.match(output, /Verified image optimization/);
          }
        } else if (run.mode.startsWith("image-pre-source-role-")) {
          assert.equal(state.roleCandidateInitiallyNonActionable, true);
          assert.equal(state.roleOnlyTransient, true);
          assert.equal(state.roleCandidateStillConnected, true);
          assert.deepEqual(state.labels, ["first.png", "first.webp"]);
          if (refused) assert.equal(state.sends, 0);
          else {
            assert.deepEqual(state.sentFiles, ["first.webp"]);
            assert.match(output, /Verified image optimization/);
          }
        } else if (run.mode.startsWith("image-pre-source-attribute-")) {
          assert.equal(state.attributeCandidateInitiallyUnlabelled, true);
          assert.equal(state.attributeOnlyTransientLabel, true);
          assert.equal(state.attributeCandidateStillConnected, true);
          if (run.mode.includes("-attribute-editor-"))
            assert.equal(state.attributeEditorBoundaryChanged, true);
          assert.deepEqual(state.labels, ["first.png", "first.webp"]);
          if (refused) assert.equal(state.sends, 0);
          else {
            assert.deepEqual(state.sentFiles, ["first.webp"]);
            assert.match(output, /Verified image optimization/);
          }
        } else if (run.mode.startsWith("image-fallback-send-remount-")) {
          assert.equal(state.sendTemporarilyMissing, true);
          assert.equal(state.sendRemounted, true);
          if (run.mode.endsWith("-editor-gap")) assert.equal(state.fallbackEditorRemoved, true);
          if (run.mode.endsWith("-replacement"))
            assert.equal(state.fallbackControlReplacement, true);
          if (refused) assert.equal(state.sends, 0);
          else {
            assert.deepEqual(state.sentFiles, [
              run.mode.endsWith("-webp") ? "first.webp" : "first.png",
            ]);
            assert.equal(state.sends, 1);
          }
        } else if (run.mode.startsWith("image-supported-")) {
          assert.deepEqual(state.labels, ["first.png", "first.webp"]);
          if (run.mode.startsWith("image-supported-role-"))
            assert.equal(state.historicalOpaqueRoleChanged, true);
          if (refused) {
            if (
              run.mode === "image-supported-scope-attribute-cleared" ||
              run.mode === "image-supported-scope-attribute-changed" ||
              run.mode === "image-supported-scope-attribute-japanese"
            )
              assert.equal(state.historicalScopeLost, true);
            else if (run.mode.endsWith("-detachment")) assert.equal(state.nestedRemoved, true);
            else assert.equal(state.supportedExtra, true);
            assert.equal(state.sends, 0);
          } else {
            if (run.mode === "image-supported-scope-attribute-continuous")
              assert.equal(state.scopeContinuous, true);
            if (
              run.mode === "image-supported-scope-attribute-foreign" ||
              run.mode === "image-supported-scope-attribute-nonchip"
            )
              assert.equal(state.scopeUnrelated, true);
            if (run.mode === "image-supported-nested-nonchip")
              assert.equal(state.nestedNonchip, true);
            if (run.mode === "image-supported-nested-foreign")
              assert.equal(state.nestedForeign, true);
            if (run.mode === "image-supported-outside-role")
              assert.equal(state.supportedOutside, true);
            assert.deepEqual(state.sentFiles, ["first.webp"]);
            assert.match(output, /Verified image optimization/);
          }
        } else if (run.mode.startsWith("image-incomplete-")) {
          assert.equal(state.incompleteReceiptConfirmed, true);
          const initial = run.mode === "image-incomplete-stem-ordinary" ? "first" : "fi…png";
          const labels =
            run.mode === "image-incomplete-direct-webp"
              ? [initial, "first.webp"]
              : run.mode === "image-incomplete-replacement-webp"
                ? [initial, "<empty>", "first.png", "first.webp"]
                : run.mode === "image-incomplete-named-webp"
                  ? [initial, "first.png", "first.webp"]
                  : run.mode === "image-incomplete-named-ordinary"
                    ? [initial, "first.png"]
                    : [initial];
          assert.deepEqual(state.labels, labels);
          if (run.mode.endsWith("webp")) assert.equal(state.sends, 0);
          else {
            assert.deepEqual(state.sentFiles, ["first.png"]);
            assert.doesNotMatch(output, /Verified image optimization/);
          }
        } else if (run.mode === "image-delayed-webp") {
          assert.equal(state.idleWhileDisabled, true);
          assert.equal(state.enabledAfterOptimization, true);
          assert.deepEqual(state.labels, ["first.png", "first(1).webp"]);
          assert.deepEqual(state.sentFiles, ["first(1).webp"]);
          assert.match(output, /Verified image optimization/);
        } else if (run.mode === "image-progress-restart") {
          assert.equal(state.progressBrieflyIdle, true);
          assert.equal(state.progressRestarted, true);
          assert.deepEqual(state.sentFiles, ["first.png"]);
        } else if (run.mode === "image-insecure-http") {
          assert.equal(state.secureContext, false);
          assert.deepEqual(state.sentFiles, ["first.png"]);
        }
        assert.equal(meta.browser?.runtime?.promptSubmitted, !refused);
      }
      results.push({
        name,
        code,
        ...state,
        assignments: state.assignments.map(({ name, bytes }) => ({
          name,
          sha256: createHash("sha256").update(Buffer.from(bytes)).digest("hex"),
        })),
      });
    } finally {
      if (!finished) child.kill("SIGTERM");
      if (interceptor) {
        const processes = await interceptor.client.SystemInfo.getProcessInfo().catch(() => null);
        if (processes) {
          const recordedPid = Number(
            await fs.readFile(path.join(interceptor.profile, "chrome.pid"), "utf8"),
          );
          assert.equal(
            processes.processInfo.find((p) => p.type === "browser")?.id,
            recordedPid,
            "cleanup must target the CLI-owned Chrome process",
          );
          await interceptor.client.Browser.close().catch(() => {});
        }
      }
      await interceptor?.client.close().catch(() => {});
      await done.catch(() => {});
      clearTimeout(timer);
      clearTimeout(force);
      for (const target of await CDP.List({ port: remote.port }))
        if (
          target.type === "page" &&
          (target.url.includes(`127.0.0.1:${server.address().port}`) ||
            target.url.includes(`oracle-synthetic.test:${server.address().port}`))
        )
          await CDP.Close({ port: remote.port, id: target.id });
    }
  }
  console.log(JSON.stringify({ provider: "synthetic local fixture", results }, null, 2));
} finally {
  await Promise.resolve(remote.kill());
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
