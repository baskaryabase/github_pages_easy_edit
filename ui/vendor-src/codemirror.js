// Bundled by `npm run build:cm` into ui/vendor/codemirror.js (exposes window.CM).
import { basicSetup } from 'codemirror';
import { EditorView, keymap } from '@codemirror/view';
import { EditorState } from '@codemirror/state';
import { indentWithTab } from '@codemirror/commands';
import { html } from '@codemirror/lang-html';
import { css } from '@codemirror/lang-css';
import { javascript } from '@codemirror/lang-javascript';
import { unifiedMergeView } from '@codemirror/merge';

window.CM = { EditorView, EditorState, basicSetup, keymap, indentWithTab, html, css, javascript, unifiedMergeView };
