'use strict';
// Reads and writes the editable parts of an HTML page, marked with data-edit attributes.
// See editor/README.md for the markup conventions. No page-specific code lives here.

(function () {
  const SECTION = 'data-edit-section';
  const LIST = 'data-edit-list';

  function parse(text) {
    return new DOMParser().parseFromString(text, 'text/html');
  }

  // Keep whatever came before <html> (normally the doctype) exactly as it was.
  function serialize(doc, originalText) {
    const m = /^[\s\S]*?(?=<html[\s>])/i.exec(originalText || '');
    const prefix = m ? m[0] : '<!DOCTYPE html>\n';
    // The parser moves whitespace after </body></html> into the body; restore the original ending.
    const tail = /(\s*)<\/body>\s*<\/html>\s*$/i.exec(originalText || '');
    const last = doc.body && doc.body.lastChild;
    if (tail && last && last.nodeType === 3 && !last.textContent.trim()) {
      if (tail[1]) last.textContent = tail[1]; else last.remove();
    }
    return prefix + doc.documentElement.outerHTML.replace(/\s*$/, '\n');
  }

  const listOf = (el) => el.parentElement && el.parentElement.closest(`[${LIST}]`);
  const sectionOf = (el) => el.closest(`[${SECTION}]`);

  // Top-level editable things (fields and lists) grouped by section, in page order.
  function sections(doc) {
    const out = new Map();
    for (const el of doc.querySelectorAll(`[data-edit], [${LIST}]`)) {
      if (listOf(el)) continue; // handled by its list
      const sec = sectionOf(el);
      const key = sec ? sec.getAttribute(SECTION) : 'General';
      if (!out.has(key)) out.set(key, { label: key, route: sec ? sec.getAttribute('data-edit-route') || '' : '', items: [] });
      out.get(key).items.push(el);
    }
    // "General" (header, footer, page title) first.
    const arr = [...out.values()];
    arr.sort((a, b) => (a.label === 'General' ? -1 : b.label === 'General' ? 1 : 0));
    return arr;
  }

  function groupOf(el) {
    const g = el.closest('[data-edit-group]');
    const sec = sectionOf(el);
    if (!g || (sec && !sec.contains(g))) return '';
    return g.getAttribute('data-edit-group');
  }

  const kind = (el) => el.getAttribute('data-edit') || 'text';
  const label = (el) => el.getAttribute('data-label') || el.getAttribute(LIST) || el.tagName.toLowerCase();

  function get(el) {
    const k = kind(el);
    if (k.startsWith('attr:')) return el.getAttribute(k.slice(5)) || '';
    if (k === 'image') return el.getAttribute('src') || '';
    if (k === 'multiline') {
      let s = '';
      for (const n of el.childNodes) s += n.nodeName === 'BR' ? '\n' : n.textContent;
      return s;
    }
    return el.textContent;
  }

  function set(el, value) {
    const k = kind(el);
    if (k.startsWith('attr:')) return el.setAttribute(k.slice(5), value);
    if (k === 'image') return el.setAttribute('src', value);
    if (k === 'multiline') {
      el.replaceChildren();
      value.split(/\r?\n/).forEach((line, i) => {
        if (i) el.append(el.ownerDocument.createElement('br'));
        el.append(line);
      });
      return;
    }
    el.textContent = value;
    // Link types keep the surrounding link's address in sync with the visible text.
    const a = el.closest('a');
    if (!a) return;
    if (k === 'tel') a.setAttribute('href', 'tel:' + value.replace(/[^\d+]/g, ''));
    if (k === 'email') a.setAttribute('href', 'mailto:' + value.trim());
    if (k === 'url') a.setAttribute('href', /^https?:\/\//i.test(value) ? value.trim() : 'https://' + value.trim());
  }

  // ----- lists -----
  const listItems = (list) => [...list.children];
  function itemFields(item) {
    const own = item.hasAttribute('data-edit') ? [item] : [];
    return own.concat([...item.querySelectorAll('[data-edit]')].filter((f) => listOf(f) === item.closest(`[${LIST}]`) || f === item));
  }
  function itemTitle(item, i, list) {
    const first = itemFields(item).find((f) => ['text', 'tel', 'email', 'url'].includes(kind(f)));
    const t = first && get(first).trim();
    return t || `${list.getAttribute('data-item-label') || 'Item'} ${i + 1}`;
  }
  // Adds a copy of the last item (keeping whitespace between items tidy).
  function addItem(list) {
    const items = listItems(list);
    const last = items[items.length - 1];
    const clone = last.cloneNode(true);
    const gap = last.previousSibling && last.previousSibling.nodeType === 3 && !last.previousSibling.textContent.trim() ? last.previousSibling.textContent : '';
    last.after(clone);
    if (gap) last.after(list.ownerDocument.createTextNode(gap));
    return clone;
  }
  function moveItem(list, i, dir) {
    const items = listItems(list);
    const a = items[i], b = items[i + dir];
    if (!a || !b) return;
    if (dir < 0) list.insertBefore(a, b); else list.insertBefore(b, a);
  }
  function removeItem(list, i) {
    const item = listItems(list)[i];
    const prev = item.previousSibling;
    if (prev && prev.nodeType === 3 && !prev.textContent.trim()) prev.remove();
    item.remove();
  }

  window.Fields = { parse, serialize, sections, groupOf, kind, label, get, set, listItems, itemFields, itemTitle, addItem, moveItem, removeItem };
})();
