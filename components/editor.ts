import { newBlock, applyChanges, insertIndex, taskMoveIndices, toWhatsApp, fromWhatsApp } from '@/lib/shared';
import type { Block, BlockChanges, BlockProps, BlockType, Data, List, TaskPlacement } from '@/lib/shared';
import type { Api, ApiError } from '@/lib/api';
import { completionDayLabels, completionDays } from '@/lib/completed';
import { toast } from 'sonner';
import { play } from 'cuelume';
import { initDictation } from './dictation-controller';

const $ = (id: string) => document.getElementById(id)!;

const BLOCK_HTML = `<div class="block">
  <button class="circle check" tabindex="-1" title="Completar (Ctrl+Enter)">
    <svg viewBox="0 0 16 16"><path d="M4.5 8.2l2.3 2.3 4.7-4.9"/></svg>
  </button>
  <span class="marker"></span>
  <div class="line" contenteditable="true"></div>
  <div class="task-moves" hidden>
    <button class="icon-btn" data-move="before" aria-label="Subir tarea" title="Subir tarea">
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 9.5l4-4 4 4"/></svg>
    </button>
    <button class="icon-btn" data-move="after" aria-label="Bajar tarea" title="Bajar tarea">
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6.5l4 4 4-4"/></svg>
    </button>
  </div>
  <button class="icon-btn delete" tabindex="-1" title="Eliminar">
    <svg viewBox="0 0 16 16"><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5"/></svg>
  </button>
  <button class="icon-btn star" tabindex="-1" title="Importante">
    <svg viewBox="0 0 16 16"><path d="M8 1.8l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.6l-3.8 2 .7-4.3-3.1-3 4.3-.6Z"/></svg>
  </button>
</div>`;

const ui = {
  tabList: $('tab-list'),
  content: $('content'),
  page: $('page'),
  completed: $('completed'),
  completedToggle: $('completed-toggle'),
  completedCount: $('completed-count'),
  completedPanel: $('completed-panel'),
  completedGroups: $('completed-groups'),
  toolbar: $('toolbar'),
  copy: $('copy'),
  template: Object.assign(document.createElement('template'), { innerHTML: BLOCK_HTML }),
};

const prefs = {
  get<T>(key: string, fallback: T): T {
    try {
      return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback;
    } catch {
      return fallback;
    }
  },
  set(key: string, value: unknown) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {}
  },
};

const COMPLETED_PREF = 'collapsedCompletedLists';
const collapsedCompletedLists = new Set(prefs.get<string[]>(COMPLETED_PREF, []));
const CACHE_KEYS = ['data', 'queue', 'activeList', COMPLETED_PREF];

export function clearCache() {
  cancelDictation();
  collapsedCompletedLists.clear();
  for (const key of CACHE_KEYS) {
    try {
      localStorage.removeItem(key);
    } catch {}
  }
}

let api: Api | undefined;
const cached = prefs.get<Partial<Data>>('data', {});
let data: Data = { lists: cached.lists ?? [], blocks: cached.blocks ?? [] };
let activeListId = prefs.get<string | null>('activeList', null);
let editingTab = false;
let pendingRender = false;
let dictating = false;

const nodes = new Map<string, HTMLElement>();
const dayNodes = new Map<string, HTMLElement>();
const dirty = new Set<string>();
const queue = prefs.get<[string, unknown[]][]>('queue', []);
let syncing = false;
let incoming: Data | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const POLL_MS = 15000;

function saveCache() {
  prefs.set('data', data);
  prefs.set('queue', queue);
}

function activeList() {
  return data.lists.find(l => l.id === activeListId) || data.lists[0];
}

const byId = (id: string) => data.blocks.find(b => b.id === id);
function copyBlocks(listId: string) {
  const blocks = data.blocks.filter(b => b.listId === listId);
  for (let i = 0; i < blocks.length; i++) {
    let end = i;
    while (blocks[end]?.type === 'todo') end++;
    if (end - i < 2) continue;
    blocks.splice(i, end - i, ...blocks.slice(i, end).sort((a, b) => +!!a.done - +!!b.done));
    i = end - 1;
  }
  return blocks;
}

function lineOf(el: Element): HTMLElement;
function lineOf(el: string | Element | null | undefined): HTMLElement | null | undefined;
function lineOf(el: string | Element | null | undefined) {
  return (typeof el === 'string' ? nodes.get(el) : el)?.querySelector<HTMLElement>('.line');
}

function siblingBlock(el: HTMLElement, placement: TaskPlacement) {
  const sibling = placement === 'before' ? el.previousElementSibling : el.nextElementSibling;
  return sibling?.matches('.block') ? sibling as HTMLElement : null;
}

function navigationNeighbor(el: HTMLElement, placement: TaskPlacement) {
  const sibling = siblingBlock(el, placement);
  if (sibling || ui.completed.hidden || ui.completedPanel.inert) return sibling;
  const group = el.parentElement;
  if (group === ui.page) {
    return placement === 'after' ? ui.completedGroups.querySelector('.block') : null;
  }
  if (placement === 'before') {
    return group?.previousElementSibling?.lastElementChild ?? ui.completed.previousElementSibling;
  }
  return group?.nextElementSibling?.querySelector('.block') ?? null;
}

function closestLine(node: Node | null) {
  const el = node instanceof Element ? node : node?.parentElement;
  return el?.closest<HTMLElement>('.line');
}

function selectionAcrossLines() {
  const selection = getSelection()!;
  const anchor = closestLine(selection.anchorNode);
  const focus = closestLine(selection.focusNode);
  return anchor && focus && anchor !== focus && ui.page.contains(anchor) && ui.page.contains(focus)
    ? selection.getRangeAt(0) : null;
}

function linePosition(line: HTMLElement, x: number, y: number) {
  const box = line.getBoundingClientRect();
  const left = Math.min(Math.max(x, box.left), box.right - 1);
  const top = Math.min(Math.max(y, box.top + 1), box.bottom - 1);
  const pos = document.caretPositionFromPoint?.(left, top);
  if (pos && line.contains(pos.offsetNode)) return { node: pos.offsetNode, offset: pos.offset };
  const range = document.caretRangeFromPoint?.(left, top);
  if (range && line.contains(range.startContainer)) return { node: range.startContainer, offset: range.startOffset };
  return { node: line, offset: x < box.left ? 0 : line.childNodes.length };
}

function send(method: string, ...args: unknown[]) {
  queue.push([method, args]);
  saveCache();
  if (!syncing) drain();
}

const retryable = (err: ApiError) => !err.status || err.status >= 500;

let offline = false;
function syncFailed() {
  if (offline) return;
  offline = true;
  toast.warning('Sin conexión con el servidor', { id: 'sync', description: 'Tus cambios se guardan aquí y se sincronizarán al volver.' });
}
function syncOk() {
  if (!offline) return;
  offline = false;
  toast.success('Conexión recuperada', { id: 'sync', description: undefined });
}

async function drain() {
  if (syncing || !api) return;
  syncing = true;
  try {
    while (queue.length) {
      const [method, args] = queue[0];
      try {
        incoming = await api.call(method, ...args);
        syncOk();
      } catch (e) {
        const err = e as ApiError;
        if (err.status === 401) return api.unauthorized();
        if (retryable(err)) return syncFailed();
        toast.error(err.message);
        incoming = await api.load().catch(() => incoming);
      }
      queue.shift();
      prefs.set('queue', queue);
    }
  } finally {
    syncing = false;
  }
  if (incoming) receive(incoming);
}

async function refresh() {
  updateCompletionDayLabels();
  if (!api || document.hidden) return;
  if (queue.length) return drain();
  if (syncing) return;
  try {
    receive(await api.load());
    syncOk();
  } catch (err) {
    if ((err as ApiError).status === 401) api.unauthorized();
    else syncFailed();
  }
}

function receive(next: Data) {
  if (syncing || dirty.size || queue.length || dictating) {
    incoming = next;
    return;
  }
  incoming = null;
  data = next;
  saveCache();
  if (editingTab) {
    pendingRender = true;
    return;
  }
  render();
}

function markDirty(id: string) {
  dirty.add(id);
  flushTimer ??= setTimeout(flushText, 400);
}

function flushText() {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  for (const id of dirty) {
    const block = byId(id);
    const line = lineOf(id);
    if (!block || !line) continue;
    const text = toMarkup(line);
    if (text !== block.text) {
      block.text = text;
      send('updateBlock', id, { text });
    }
  }
  dirty.clear();
  if (incoming && !syncing) receive(incoming);
}

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const escapeHtml = (s: string) => s.replace(/[&<>"]/g, c => HTML_ESCAPES[c]);
const EMPHASIS_TAGS: Record<string, string> = { '*': 'b', _: 'i', '~': 's' };
const EMPHASIS = /(^|[^\p{L}\p{N}])([*_~])(?!\s)(.*?\S)\2(?![\p{L}\p{N}])/gu;

function emphasis(s: string): string {
  return s.replace(EMPHASIS, (_, pre: string, mark: string, inner: string) => {
    const tag = EMPHASIS_TAGS[mark];
    return `${pre}<${tag}>${emphasis(inner)}</${tag}>`;
  });
}

function toHtml(text: string) {
  return escapeHtml(text)
    .split(/(```[^]+?```|`[^`]+`)/)
    .map((part, i) => (i % 2 ? `<code>${part.replace(/^`+|`+$/g, '')}</code>` : emphasis(part)))
    .join('');
}

const MARKS: Record<string, string> = { B: '*', STRONG: '*', I: '_', EM: '_', S: '~', STRIKE: '~', DEL: '~' };

function wrapMark(s: string, mark: string) {
  const [, lead, core, trail] = s.match(/^(\s*)([^]*?)(\s*)$/)!;
  return core ? lead + mark + core + mark + trail : s;
}

function toMarkup(node: Node, inside = ''): string {
  let out = '';
  for (const n of node.childNodes) {
    if (n.nodeType === Node.TEXT_NODE) out += (n as Text).data;
    else if (n.nodeType !== Node.ELEMENT_NODE || n.nodeName === 'BR') continue;
    else if (n.nodeName === 'CODE' || n.nodeName === 'TT') out += wrapMark(n.textContent!, '```');
    else {
      const mark = MARKS[n.nodeName];
      const inner = toMarkup(n, inside + (mark || ''));
      out += mark && !inside.includes(mark) ? wrapMark(inner, mark) : inner;
    }
  }
  return out.replace(/ /g, ' ');
}

function render() {
  pendingRender = false;
  const list = activeList();
  if (!list) return;
  activeListId = list.id;
  prefs.set('activeList', list.id);
  renderTabs(list);
  renderPage(list);
}

function renderTabs(list = activeList()!) {
  if (editingTab) return;
  ui.tabList.replaceChildren(
    ...data.lists.map(l => {
      const tab = document.createElement('button');
      tab.className = 'tab' + (l.id === list.id ? ' active' : '');
      tab.textContent = l.name;
      const count = data.blocks.filter(b => b.listId === l.id && b.type === 'todo' && !b.done).length;
      if (count) {
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = String(count);
        tab.append(badge);
      }
      tab.onclick = () => {
        flushText();
        activeListId = l.id;
        render();
        ui.content.scrollTop = 0;
      };
      tab.ondblclick = () => editListName(tab, l);
      tab.oncontextmenu = e => {
        e.preventDefault();
        listMenu(tab, l);
      };
      if (l.id === list.id) {
        const more = document.createElement('span');
        more.className = 'tab-more';
        more.title = 'Opciones de la lista';
        more.innerHTML = '<svg viewBox="0 0 16 16"><circle cx="3.5" cy="8" r=".9"/><circle cx="8" cy="8" r=".9"/><circle cx="12.5" cy="8" r=".9"/></svg>';
        more.onclick = e => {
          e.stopPropagation();
          listMenu(tab, l);
        };
        tab.append(more);
      }
      return tab;
    })
  );
  const active = ui.tabList.querySelector<HTMLElement>('.active');
  if (!active) return;
  const tab = active.getBoundingClientRect();
  const box = ui.tabList.getBoundingClientRect();
  if (tab.left < box.left) ui.tabList.scrollLeft -= box.left - tab.left;
  else if (tab.right > box.right) ui.tabList.scrollLeft += tab.right - box.right;
}

function keepCaretVisible() {
  const line = document.activeElement;
  if (!line?.classList.contains('line') || !getSelection()!.rangeCount) return;
  const caret = caretRect(line as HTMLElement);
  const box = ui.content.getBoundingClientRect();
  const margin = 24;
  if (caret.bottom > box.bottom - margin) ui.content.scrollTop += caret.bottom - box.bottom + margin;
  else if (caret.top < box.top + margin) ui.content.scrollTop -= box.top + margin - caret.top;
}

function fitViewport() {
  const vv = visualViewport!;
  if (vv.scale > 1.01) return;
  document.body.style.height = vv.height < innerHeight ? `${vv.height}px` : '';
  if (scrollY) scrollTo(0, 0);
  requestAnimationFrame(keepCaretVisible);
}

function listMenu(tab: HTMLElement, list: List) {
  document.querySelector('.menu')?.remove();
  const menu = document.createElement('div');
  menu.className = 'menu';
  menu.innerHTML = '<button data-action="rename">Renombrar lista</button><hr><button data-action="delete" class="danger">Eliminar lista</button>';
  const close = () => {
    menu.remove();
    document.removeEventListener('pointerdown', outside, true);
  };
  const outside = (e: PointerEvent) => !menu.contains(e.target as Node) && close();
  menu.onclick = e => {
    const action = (e.target as Element).closest('button')?.dataset.action;
    if (!action) return;
    close();
    if (action === 'rename') editListName(tab, list);
    if (action === 'delete' && confirm(`¿Eliminar la lista "${list.name}" y todo su contenido?`)) removeList(list.id);
  };
  const r = tab.getBoundingClientRect();
  menu.style.left = `${Math.min(r.left, innerWidth - 180)}px`;
  menu.style.top = `${r.bottom + 4}px`;
  document.body.append(menu);
  document.addEventListener('pointerdown', outside, true);
}

function removeList(id: string) {
  if (data.lists.length === 1) return toast.error('No se puede borrar la única lista');
  data.lists = data.lists.filter(l => l.id !== id);
  data.blocks = data.blocks.filter(b => b.listId !== id);
  if (collapsedCompletedLists.delete(id)) prefs.set(COMPLETED_PREF, [...collapsedCompletedLists]);
  send('removeList', id);
  render();
}

function inlineListInput(value: string, onDone: (name: string | null) => void) {
  const input = document.createElement('input');
  input.className = 'tab-input';
  input.value = value;
  input.maxLength = 40;
  let finished = false;
  const finish = (save: boolean) => {
    if (finished) return;
    finished = true;
    editingTab = false;
    const name = input.value.trim();
    onDone(save && name ? name : null);
    if (pendingRender) render();
  };
  input.onkeydown = e => {
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
  };
  input.onblur = () => finish(true);
  editingTab = true;
  return input;
}

function editListName(tab: HTMLElement, list: List) {
  const input = inlineListInput(list.name, name => {
    if (name && name !== list.name) {
      list.name = name;
      send('renameList', list.id, name);
    }
    renderTabs();
  });
  tab.replaceWith(input);
  input.select();
}

function newList() {
  flushText();
  const taken = new Set(data.lists.map(l => l.name.toLowerCase()));
  let name = 'Nueva hoja';
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `Nueva hoja ${n}`;
  const list = { id: crypto.randomUUID(), name };
  data.lists.push(list);
  send('addList', name, list.id);
  play('open', { theme: 'press' });
  activeListId = list.id;
  render();
  focusEnd();
}

function updateCompletedDisclosure(listId: string) {
  const open = !collapsedCompletedLists.has(listId);
  if (ui.completed.dataset.open === String(open)) return;
  ui.completed.dataset.open = String(open);
  ui.completedToggle.setAttribute('aria-expanded', String(open));
  ui.completedPanel.inert = !open;
}

function setCompletedOpen(open: boolean) {
  const list = activeList();
  if (!list || open === !collapsedCompletedLists.has(list.id)) return;
  if (open) collapsedCompletedLists.delete(list.id);
  else collapsedCompletedLists.add(list.id);
  prefs.set(COMPLETED_PREF, [...collapsedCompletedLists]);
  updateCompletedDisclosure(list.id);
}

function updateCompletionDayLabels() {
  const label = completionDayLabels();
  for (const [day, group] of dayNodes) {
    const heading = group.firstElementChild!;
    const text = label(day);
    if (heading.textContent !== text) heading.textContent = text;
  }
}

function placeAt(parent: HTMLElement, child: HTMLElement, index: number) {
  const current = parent.children[index];
  if (child !== current) parent.insertBefore(child, current ?? null);
}

function renderCompleted(blocks: Block[], listId: string) {
  const days = completionDays(blocks);
  ui.completed.hidden = blocks.length === 0;
  const count = String(blocks.length);
  if (ui.completedCount.textContent !== count) ui.completedCount.textContent = count;
  updateCompletedDisclosure(listId);
  let index = 0;
  for (const [day, items] of days) {
    let group = dayNodes.get(day);
    if (!group) {
      group = document.createElement('div');
      group.className = 'completed-day';
      const heading = document.createElement('h3');
      heading.className = 'completed-date';
      group.append(heading);
      dayNodes.set(day, group);
    }
    placeAt(ui.completedGroups, group, index++);
    items.forEach((block, i) => placeAt(group, blockEl(block), i + 1));
  }
  for (const [day, group] of dayNodes) {
    if (days.has(day)) continue;
    group.remove();
    dayNodes.delete(day);
  }
  updateCompletionDayLabels();
}

function renderPage(list: List) {
  const blocks = data.blocks.filter(b => b.listId === list.id);
  if (!blocks.length) {
    const block = newBlock(list.id);
    data.blocks.push(block);
    send('insertBlocks', list.id, null, [block]);
    blocks.push(block);
  }
  const keep = new Set(blocks.map(b => b.id));
  for (const [id, el] of nodes) {
    if (keep.has(id)) continue;
    el.remove();
    nodes.delete(id);
    dirty.delete(id);
  }
  const completed: Block[] = [];
  let index = 0;
  for (const block of blocks) {
    if (block.type === 'todo' && block.done) completed.push(block);
    else placeAt(ui.page, blockEl(block), index++);
  }
  renderCompleted(completed, list.id);
  for (const el of ui.page.querySelectorAll<HTMLElement>(':scope > .block')) {
    const buttons = el.querySelectorAll<HTMLButtonElement>('[data-move]');
    let movable = false;
    for (const button of buttons) {
      const available = !!taskNeighbor(el, button.dataset.move as TaskPlacement);
      button.setAttribute('aria-disabled', String(!available));
      button.tabIndex = available ? 0 : -1;
      movable ||= available;
    }
    el.querySelector<HTMLElement>('.task-moves')!.hidden = !movable;
  }
  updateToolbar();
}

function blockEl(b: Block) {
  let el = nodes.get(b.id);
  if (!el) {
    el = ui.template.content.firstElementChild!.cloneNode(true) as HTMLElement;
    el.dataset.id = b.id;
    bindBlock(el);
    nodes.set(b.id, el);
  }
  el.dataset.type = b.type;
  el.classList.toggle('done', !!b.done);
  el.classList.toggle('important', !!b.important);
  el.querySelector<HTMLElement>('.check')!.title = b.done ? 'Marcar como pendiente (Ctrl+Enter)' : 'Completar (Ctrl+Enter)';
  const line = lineOf(el);
  if (document.activeElement !== line && !dirty.has(b.id) && toMarkup(line) !== b.text) line.innerHTML = toHtml(b.text);
  updateEmpty(el);
  return el;
}

function updateEmpty(el: Element) {
  const line = lineOf(el);
  const empty = !line.textContent;
  if (empty && line.innerHTML) line.innerHTML = '';
  el.classList.toggle('empty', empty);
}

function createBlocks(listId: string, afterId: string | null, props: BlockProps[]) {
  const blocks = props.map(p => newBlock(listId, p));
  data.blocks.splice(insertIndex(data, listId, afterId), 0, ...blocks);
  send('insertBlocks', listId, afterId, blocks);
  renderPage(activeList()!);
  return blocks;
}

function update(id: string, changes: BlockChanges) {
  const block = byId(id);
  if (!block) return;
  const previousType = block.type;
  const wasDone = !!block.done;
  if ('text' in changes) dirty.delete(id);
  applyChanges(block, changes);
  send('updateBlock', id, !wasDone && block.done ? { ...changes, completedAt: block.completedAt } : changes);
  if (block.type !== previousType || !!block.done !== wasDone) reorder(nodes.get(id)!);
  else blockEl(block);
  renderTabs();
  updateToolbar();
}

function removeBlock(id: string) {
  dirty.delete(id);
  data.blocks = data.blocks.filter(b => b.id !== id);
  send('removeBlock', id);
  renderPage(activeList()!);
  renderTabs();
}

function toggleDone(id: string) {
  const block = byId(id);
  if (block?.type !== 'todo') return;
  update(id, { done: !block.done });
  const el = nodes.get(id)!;
  play(block.done ? 'success' : 'toggle', { theme: 'press' });
  if (block.done && !ui.completedPanel.inert && !reducedMotion.matches) {
    el.classList.remove('just-done');
    void el.offsetWidth;
    el.classList.add('just-done');
  }
}

function taskNeighbor(el: HTMLElement, placement: TaskPlacement) {
  const sibling = siblingBlock(el, placement);
  return el.dataset.type === 'todo' && sibling?.dataset.type === 'todo' ? sibling : null;
}

function moveTask(el: HTMLElement, placement: TaskPlacement) {
  flushText();
  const target = taskNeighbor(el, placement);
  if (!target) return;
  const id = el.dataset.id!;
  const targetId = target.dataset.id!;
  const indices = taskMoveIndices(data.blocks, id, targetId, placement);
  if (!indices) return;
  const [from, to] = indices;
  const [task] = data.blocks.splice(from, 1);
  data.blocks.splice(to, 0, task);
  send('moveTask', id, targetId, placement);
  reorder(el);
}

function reorder(moved: HTMLElement) {
  const scrollTop = ui.content.scrollTop;
  const focused = document.activeElement as HTMLElement | null;
  const offset = focused?.classList.contains('line') ? caretOffset(focused) : null;
  const adjacent = siblingBlock(moved, 'after') || siblingBlock(moved, 'before');
  const originalParent = moved.parentElement;
  const before = new Map<string, number>();
  if (!reducedMotion.matches) {
    for (const [id, el] of nodes) {
      if (!el.closest('[inert]')) before.set(id, el.getBoundingClientRect().top);
    }
  }
  renderPage(activeList()!);
  if (focused && ui.page.contains(focused)) {
    if (focused.closest('[inert]')) {
      const next = lineOf(adjacent);
      if (next) setCaret(next, 0, { preventScroll: true });
      else ui.completedToggle.focus({ preventScroll: true });
    } else if (focused !== document.activeElement) {
      if (offset !== null) setCaret(focused, offset, { preventScroll: true });
      else focused.focus({ preventScroll: true });
    }
  }
  ui.content.scrollTop = scrollTop;
  if (reducedMotion.matches) return;
  for (const [id, top] of before) {
    const el = nodes.get(id);
    if (!el || el.closest('[inert]')) continue;
    if (el === moved && el.parentElement !== originalParent) continue;
    const dy = top - el.getBoundingClientRect().top;
    if (!dy) continue;
    el.animate(
      { transform: [`translateY(${dy}px)`, 'none'], zIndex: el === moved ? [1, 1] : [0, 0] },
      { duration: 420, easing: 'cubic-bezier(.2, .8, .2, 1)' }
    );
  }
}

function rangeToCaret(line: HTMLElement) {
  const range = document.createRange();
  range.selectNodeContents(line);
  const sel = getSelection()!;
  if (sel.rangeCount && line.contains(sel.anchorNode)) {
    const r = sel.getRangeAt(0);
    range.setEnd(r.startContainer, r.startOffset);
  }
  return range;
}

const caretOffset = (line: HTMLElement) => rangeToCaret(line).toString().length;
const collapsed = () => getSelection()!.isCollapsed;

function setCaret(line: HTMLElement | null | undefined, offset = 0, options?: FocusOptions) {
  if (!line || line.closest('[inert]')) return;
  line.focus(options);
  const range = document.createRange();
  const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
  let node: Text | null;
  while ((node = walker.nextNode() as Text | null)) {
    if (offset <= node.length) {
      range.setStart(node, offset);
      break;
    }
    offset -= node.length;
  }
  if (!node) {
    range.selectNodeContents(line);
    range.collapse(false);
  }
  const sel = getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
}

function focusEnd() {
  const last = ui.completed.previousElementSibling;
  if (last) setCaret(lineOf(last), Infinity);
}

function splitBlock(el: HTMLElement) {
  flushText();
  const id = el.dataset.id!;
  const block = byId(id)!;
  const line = lineOf(el);
  if (!line.textContent && block.type !== 'text') return update(id, { type: 'text' });
  if (['todo', 'bullet', 'number'].includes(block.type)) play('select', { theme: 'press' });
  const range = getSelection()!.getRangeAt(0);
  range.deleteContents();
  if (caretOffset(line) === 0 && line.textContent) {
    createBlocks(block.listId, siblingBlock(el, 'before')?.dataset.id ?? null, [{ type: block.type }]);
    return setCaret(line, 0);
  }
  const tail = document.createRange();
  tail.selectNodeContents(line);
  tail.setStart(range.startContainer, range.startOffset);
  const rest = toMarkup(tail.extractContents());
  updateEmpty(el);
  update(id, { text: toMarkup(line) });
  const [created] = createBlocks(block.listId, id, [{ type: block.type, text: rest }]);
  setCaret(lineOf(created.id), 0);
}

function mergeInto(target: HTMLElement, source: HTMLElement) {
  const line = lineOf(target);
  const offset = line.textContent.length;
  line.append(...lineOf(source).childNodes);
  updateEmpty(target);
  update(target.dataset.id!, { text: toMarkup(line) });
  removeBlock(source.dataset.id!);
  setCaret(line, offset);
}

function backspaceAtStart(el: HTMLElement) {
  flushText();
  const block = byId(el.dataset.id!)!;
  if (block.type !== 'text') return update(block.id, { type: 'text' });
  const prev = siblingBlock(el, 'before');
  if (prev) mergeInto(prev, el);
}

function deleteAtEnd(el: HTMLElement) {
  flushText();
  const next = siblingBlock(el, 'after');
  if (next) mergeInto(el, next);
}

function caretRect(line: HTMLElement) {
  const range = getSelection()!.getRangeAt(0).cloneRange();
  range.collapse(true);
  return range.getClientRects()[0] || line.getBoundingClientRect();
}

function moveVertical(el: HTMLElement, dir: number, e: KeyboardEvent) {
  const line = lineOf(el);
  const target = lineOf(navigationNeighbor(el, dir < 0 ? 'before' : 'after'));
  if (!target) return;
  const r = caretRect(line);
  const box = line.getBoundingClientRect();
  const lineHeight = parseFloat(getComputedStyle(line).lineHeight) || 20;
  const onEdge = dir < 0 ? r.top - box.top < lineHeight * 0.75 : box.bottom - r.bottom < lineHeight * 0.75;
  if (!onEdge) return;
  e.preventDefault();
  const t = target.getBoundingClientRect();
  const x = Math.min(Math.max(r.left, t.left), t.right - 1);
  const y = dir < 0 ? t.bottom - lineHeight / 2 : t.top + lineHeight / 2;
  const pos = document.caretRangeFromPoint?.(x, y);
  target.focus();
  if (pos && target.contains(pos.startContainer)) {
    const sel = getSelection()!;
    sel.removeAllRanges();
    sel.addRange(pos);
  } else setCaret(target, dir < 0 ? Infinity : 0);
}

const SHORTCUTS: [RegExp, BlockChanges][] = [
  [/^\[ ?\] $/, { type: 'todo' }],
  [/^\[[xX]\] $/, { type: 'todo', done: true }],
  [/^[-*•] $/, { type: 'bullet' }],
  [/^\d+[.)] $/, { type: 'number' }],
  [/^> $/, { type: 'quote' }],
];

function markdownShortcut(el: HTMLElement) {
  if (byId(el.dataset.id!)?.type !== 'text') return false;
  const line = lineOf(el);
  const before = rangeToCaret(line);
  const typed = before.toString().replace(/ /g, ' ');
  const hit = SHORTCUTS.find(([re]) => re.test(typed));
  if (!hit) return false;
  if (hit[1].done) setCompletedOpen(true);
  before.deleteContents();
  updateEmpty(el);
  update(el.dataset.id!, { ...hit[1], text: toMarkup(line) });
  setCaret(line, 0);
  return true;
}

function paste(el: HTMLElement, e: ClipboardEvent) {
  e.preventDefault();
  const raw = e.clipboardData!.getData('text/plain').replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  if (!raw) return;
  const line = lineOf(el);
  const parsed = fromWhatsApp(raw);
  if (parsed.length === 1 && (parsed[0].type === 'text' || line.textContent)) {
    document.execCommand('insertText', false, raw);
    return;
  }
  flushText();
  const id = el.dataset.id!;
  const block = byId(id)!;
  const range = getSelection()!.getRangeAt(0);
  range.deleteContents();
  const tailRange = document.createRange();
  tailRange.selectNodeContents(line);
  tailRange.setStart(range.startContainer, range.startOffset);
  const tailFragment = tailRange.extractContents();
  const tailLength = tailFragment.textContent.length;
  parsed.at(-1)!.text += toMarkup(tailFragment);
  const [first, ...rest] = parsed;
  const text = toMarkup(line) + first.text;
  const changes = !line.textContent && block.type === 'text' ? { ...first, text } : { text };
  if (rest.length ? rest.at(-1)!.done : changes.done) setCompletedOpen(true);
  line.innerHTML = toHtml(text);
  updateEmpty(el);
  update(id, changes);
  const created = createBlocks(block.listId, id, rest);
  const target = created.length ? lineOf(created.at(-1)!.id)! : line;
  setCaret(target, target.textContent.length - tailLength);
}

function toggleCode() {
  const line = document.activeElement as HTMLElement | null;
  if (!line?.classList.contains('line')) return;
  const sel = getSelection()!;
  const range = sel.getRangeAt(0);
  const start = range.startContainer;
  const code = (start.nodeType === Node.ELEMENT_NODE ? (start as Element) : start.parentElement!).closest('code, tt');
  if (code && line.contains(code)) code.replaceWith(...code.childNodes);
  else if (!range.collapsed) {
    const el = document.createElement('code');
    el.textContent = range.extractContents().textContent;
    range.insertNode(el);
    sel.selectAllChildren(el);
  }
  markDirty(line.parentElement!.dataset.id!);
}

function format(cmd: string) {
  if (!document.activeElement?.classList.contains('line') || selectionAcrossLines()) return;
  if (cmd === 'code') toggleCode();
  else document.execCommand(cmd);
  updateToolbar();
}

let lastBlockId = '';

function currentBlockEl() {
  const last = nodes.get(lastBlockId);
  return document.activeElement?.closest<HTMLElement>('.block') ||
    (last && !last.closest('[inert]') ? last : ui.completed.previousElementSibling as HTMLElement | null);
}

function prepareDictation() {
  if (selectionAcrossLines()) return null;
  const el = currentBlockEl();
  if (!el) return null;
  const id = el.dataset.id!;
  const line = lineOf(el);
  const selection = getSelection();
  const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
  const inLine = range && line.contains(range.startContainer) && line.contains(range.endContainer);
  const before = document.createRange();
  before.selectNodeContents(line);
  if (inLine) before.setEnd(range.startContainer, range.startOffset);
  const start = before.toString().length;
  const end = start + (inLine ? range.toString().length : 0);
  dictating = true;
  return (text: string) => {
    dictating = false;
    if (line.isConnected && byId(id)) {
      setCaret(line, end);
      const endRange = getSelection()!.getRangeAt(0).cloneRange();
      setCaret(line, start);
      const insertion = getSelection()!.getRangeAt(0);
      insertion.setEnd(endRange.endContainer, endRange.endOffset);
      if (text) {
        const content = line.textContent;
        const leading = start && !/\s/.test(content[start - 1]) ? ' ' : '';
        const trailing = end < content.length && !/^[\s.,;:!?)]/.test(content.slice(end)) ? ' ' : '';
        const addition = leading + text + trailing;
        if (!document.execCommand('insertText', false, addition)) {
          insertion.deleteContents();
          const node = document.createTextNode(addition);
          insertion.insertNode(node);
          setCaret(line, start + addition.length);
        }
        updateEmpty(el);
        markDirty(id);
        flushText();
      }
    }
    if (incoming && !syncing && !queue.length) receive(incoming);
  };
}

function setTypeAcross(range: Range, type: BlockType) {
  flushText();
  const sel = getSelection()!;
  const { anchorNode, anchorOffset, focusNode, focusOffset } = sel;
  const blocks = Array.from(ui.page.querySelectorAll<HTMLElement>(':scope > .block'))
    .filter(el => range.intersectsNode(lineOf(el)))
    .map(el => byId(el.dataset.id!)!)
    .filter(Boolean);
  const next = blocks.every(b => b.type === type) ? 'text' : type;
  for (const b of blocks) if (b.type !== next) update(b.id, { type: next });
  if (anchorNode?.isConnected && focusNode?.isConnected) sel.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
  updateToolbar();
}

function setType(type: BlockType) {
  const across = selectionAcrossLines();
  if (across) return setTypeAcross(across, type);
  const el = currentBlockEl();
  if (!el) return;
  flushText();
  const block = byId(el.dataset.id!)!;
  const line = lineOf(el);
  const hadFocus = document.activeElement === line;
  const offset = hadFocus ? caretOffset(line) : Infinity;
  update(block.id, { type: block.type === type ? 'text' : type });
  setCaret(line, offset);
}

const FORMAT_TAGS: Record<string, string> = { code: 'code, tt', strikeThrough: 's, strike, del' };

function updateToolbar() {
  const el = document.activeElement?.closest?.<HTMLElement>('.block');
  const type = el && byId(el.dataset.id!)?.type;
  for (const btn of ui.toolbar.querySelectorAll<HTMLElement>('[data-cmd]')) {
    const cmd = btn.dataset.cmd!;
    const tags = FORMAT_TAGS[cmd];
    const node = getSelection()!.anchorNode;
    const inTag = () => !!(node?.nodeType === Node.ELEMENT_NODE ? (node as Element) : node?.parentElement)?.closest(tags);
    btn.classList.toggle('on', !!el && (tags ? inTag() : document.queryCommandState(cmd)));
  }
  for (const btn of ui.toolbar.querySelectorAll<HTMLElement>('[data-block]')) btn.classList.toggle('on', btn.dataset.block === type);
}

function onKeyDown(el: HTMLElement, e: KeyboardEvent) {
  const ctrl = e.ctrlKey || e.metaKey;
  const line = lineOf(el);
  if (e.isComposing) return;
  if (ctrl && e.shiftKey && ['Digit7', 'Digit8', 'Digit9'].includes(e.code)) {
    e.preventDefault();
    return setType(({ Digit7: 'number', Digit8: 'bullet', Digit9: 'todo' } as Record<string, BlockType>)[e.code]);
  }
  if (selectionAcrossLines()) return;
  if (ctrl && e.shiftKey && e.code === 'KeyX') {
    e.preventDefault();
    return format('strikeThrough');
  }
  if (ctrl && !e.shiftKey && e.code === 'KeyE') {
    e.preventDefault();
    return format('code');
  }
  if (ctrl && !e.shiftKey && e.code === 'KeyU') return e.preventDefault();
  if (ctrl && e.key === 'Enter') {
    e.preventDefault();
    return toggleDone(el.dataset.id!);
  }
  if (e.key === 'Enter') {
    e.preventDefault();
    return splitBlock(el);
  }
  if (e.key === 'Backspace' && collapsed() && caretOffset(line) === 0) {
    e.preventDefault();
    return backspaceAtStart(el);
  }
  if (e.key === 'Delete' && collapsed() && caretOffset(line) === line.textContent.length) {
    e.preventDefault();
    return deleteAtEnd(el);
  }
  if (e.shiftKey || ctrl || e.altKey) return;
  if (e.key === 'ArrowUp') moveVertical(el, -1, e);
  if (e.key === 'ArrowDown') moveVertical(el, 1, e);
  if (e.key === 'ArrowLeft' && collapsed() && caretOffset(line) === 0) {
    const target = lineOf(navigationNeighbor(el, 'before'));
    if (target) {
      e.preventDefault();
      setCaret(target, Infinity);
    }
  }
  if (e.key === 'ArrowRight' && collapsed() && caretOffset(line) === line.textContent.length) {
    const target = lineOf(navigationNeighbor(el, 'after'));
    if (target) {
      e.preventDefault();
      setCaret(target, 0);
    }
  }
}

function bindBlock(el: HTMLElement) {
  const id = el.dataset.id!;
  const line = lineOf(el);
  for (const btn of el.querySelectorAll('button')) btn.onmousedown = e => e.preventDefault();
  for (const btn of el.querySelectorAll<HTMLButtonElement>('[data-move]')) {
    btn.onclick = () => moveTask(el, btn.dataset.move as TaskPlacement);
  }
  el.querySelector<HTMLElement>('.check')!.onclick = () => toggleDone(id);
  el.querySelector<HTMLElement>('.star')!.onclick = () => update(id, { important: !byId(id)?.important });
  el.querySelector<HTMLElement>('.delete')!.onclick = () => {
    const next = navigationNeighbor(el, 'after') || navigationNeighbor(el, 'before');
    removeBlock(id);
    if (next?.isConnected) setCaret(lineOf(next), Infinity);
  };
  el.onmousedown = e => {
    if (e.target !== el && !(e.target as Element).classList.contains('marker')) return;
    e.preventDefault();
    setCaret(line, Infinity);
  };
  line.addEventListener('keydown', e => onKeyDown(el, e));
  line.addEventListener('beforeinput', e => {
    if (selectionAcrossLines()) return e.preventDefault();
    if (e.inputType === 'insertParagraph' || e.inputType === 'insertLineBreak') {
      e.preventDefault();
      splitBlock(el);
    } else if (e.inputType === 'deleteContentBackward' && collapsed() && caretOffset(line) === 0) {
      e.preventDefault();
      backspaceAtStart(el);
    }
  });
  line.addEventListener('input', e => {
    const { inputType, data } = e as InputEvent;
    updateEmpty(el);
    if (inputType === 'insertText' && data === ' ' && markdownShortcut(el)) return;
    markDirty(id);
  });
  line.addEventListener('paste', e => selectionAcrossLines() ? e.preventDefault() : paste(el, e));
  line.addEventListener('drop', e => e.dataTransfer!.files.length && e.preventDefault());
  line.addEventListener('focus', () => {
    lastBlockId = id;
    updateToolbar();
  });
  line.addEventListener('blur', () => {
    flushText();
    if (!document.hasFocus() || !line.isConnected) return;
    const html = toHtml(toMarkup(line));
    if (line.innerHTML !== html) line.innerHTML = html;
    const block = byId(id);
    if (block) blockEl(block);
    updateToolbar();
  });
}

// Native mouse selection stops at the boundary of each editable line.
let dragAnchor: { node: Node; offset: number } | null = null;
let mouseSelection = false;
ui.page.addEventListener('pointerdown', e => {
  mouseSelection = e.pointerType === 'mouse';
});

ui.page.addEventListener('mousedown', e => {
  dragAnchor = null;
  const line = closestLine(e.target as Node);
  if (!mouseSelection || !line || e.button !== 0 || e.detail > 1) return;
  e.preventDefault();
  const selection = getSelection()!;
  const anchorLine = closestLine(selection.anchorNode);
  if (e.shiftKey && anchorLine && ui.page.contains(anchorLine)) {
    dragAnchor = { node: selection.anchorNode!, offset: selection.anchorOffset };
    const point = linePosition(line, e.clientX, e.clientY);
    selection.setBaseAndExtent(dragAnchor.node, dragAnchor.offset, point.node, point.offset);
  } else {
    line.focus({ preventScroll: true });
    dragAnchor = linePosition(line, e.clientX, e.clientY);
    selection.collapse(dragAnchor.node, dragAnchor.offset);
  }
});

ui.page.addEventListener('mousemove', e => {
  if (e.buttons !== 1 || !dragAnchor?.node.isConnected) return;
  const line = lineOf((e.target as Element).closest('.block'));
  if (!line) return;
  const point = linePosition(line, e.clientX, e.clientY);
  getSelection()!.setBaseAndExtent(dragAnchor.node, dragAnchor.offset, point.node, point.offset);
});

document.addEventListener('mouseup', () => {
  dragAnchor = null;
});

ui.page.addEventListener('copy', e => {
  const range = selectionAcrossLines();
  if (!range || !e.clipboardData) return;
  const lines = range.cloneContents().querySelectorAll('.line');
  e.clipboardData.setData('text/plain', Array.from(lines, line => line.textContent).join('\n'));
  e.preventDefault();
});

ui.page.addEventListener('cut', e => {
  if (selectionAcrossLines()) e.preventDefault();
});

ui.page.addEventListener('dragstart', e => {
  if (selectionAcrossLines()) e.preventDefault();
});

ui.content.addEventListener('mousedown', e => {
  if (e.target !== ui.content && e.target !== ui.page) return;
  if (!activeList()) return;
  const last = ui.completed.previousElementSibling as HTMLElement | null;
  const bottom = ui.completed.hidden ? last : ui.completed;
  if (bottom && e.clientY < bottom.getBoundingClientRect().bottom) return;
  e.preventDefault();
  if (last?.dataset.type === 'text' && !lineOf(last).textContent) return setCaret(lineOf(last), 0);
  const [created] = createBlocks(activeList()!.id, last?.dataset.id ?? null, [{}]);
  setCaret(lineOf(created.id), 0);
});

for (const btn of ui.toolbar.querySelectorAll('button')) btn.onmousedown = e => e.preventDefault();
for (const btn of ui.toolbar.querySelectorAll<HTMLElement>('[data-cmd]')) btn.onclick = () => format(btn.dataset.cmd!);
for (const btn of ui.toolbar.querySelectorAll<HTMLElement>('[data-block]')) btn.onclick = () => setType(btn.dataset.block as BlockType);

let copiedTimer: ReturnType<typeof setTimeout> | undefined;
async function copyPage() {
  flushText();
  try {
    await navigator.clipboard.writeText(toWhatsApp(copyBlocks(activeList()!.id)));
  } catch {
    return toast.error('No se pudo copiar al portapapeles');
  }
  ui.copy.classList.add('copied');
  ui.copy.querySelector('.copy-label')!.textContent = 'Copiado';
  clearTimeout(copiedTimer);
  copiedTimer = setTimeout(() => {
    ui.copy.classList.remove('copied');
    ui.copy.querySelector('.copy-label')!.textContent = 'Copiar';
  }, 1600);
}

ui.copy.onclick = copyPage;
ui.completedToggle.onclick = () => setCompletedOpen(ui.completedPanel.inert);
const cancelDictation = initDictation(prepareDictation);
document.addEventListener('selectionchange', updateToolbar);

$('new-list').onclick = newList;

document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.code === 'KeyC') {
    e.preventDefault();
    copyPage();
  }
});

window.addEventListener('pagehide', flushText);
document.addEventListener('visibilitychange', () => (document.hidden ? flushText() : refresh()));
window.addEventListener('online', refresh);
visualViewport?.addEventListener('resize', fitViewport);
visualViewport?.addEventListener('scroll', fitViewport);

let contentHeight = 0;
let grow: Animation | undefined;
new ResizeObserver(() => {
  const height = ui.content.clientHeight;
  const delta = height - contentHeight;
  contentHeight = height;
  if (delta <= 0 || height === delta || ui.content.scrollHeight > height || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const to = ui.page.offsetHeight;
  grow?.cancel();
  grow = ui.page.animate({ maxHeight: [`${to - delta}px`, `${to}px`] }, { duration: 260, easing: 'cubic-bezier(.2, .8, .2, 1)' });
}).observe(ui.content);
setInterval(refresh, POLL_MS);

if (data.lists.length) {
  render();
}

export async function start(backend: Api) {
  api = backend;
  await refresh();
}
