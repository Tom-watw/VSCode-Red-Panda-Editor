'use strict';

const { cppLanguages } = require('./indent');
const { stateBefore } = require('./editing');
const { CppLexer } = require('./cppLexer');

const pairs = new Set(['()', '[]', '{}', '<>', '""', "''", '``', '“”', '‘’', '«»',
  '（）', '［］', '｛｝', '【】', '《》', '「」', '『』']);

function needsSemicolon(document, caret, options) {
  const { line, character } = caret;
  const text = document.lineAt(line).text;
  // Don't separate the closing brace from an existing terminator or declarator.
  if (text.slice(character - 1, character + 1) !== '{}') return false;
  const next = new CppLexer().read(text.slice(character + 1))[0]?.value;
  if (next && next !== '}') return false;
  const state = stateBefore(document, line, options);
  state.line(text.slice(0, character), false);
  return state.lastToken === '{' && state.stack.at(-1)?.isClass === true;
}

// Changes use offsets in the old document. Calculate the exact inner ranges
// VS Code will select in the new document, including earlier cursors' edits.
function matchPairs(changes, count, language) {
  if (changes.length < count || changes.length > 2 * count) return;
  const braces = cppLanguages.has(language) && changes.some(c => c.text === '{}');
  if (!braces && changes.length !== 2 * count) return;
  const edits = changes.slice().sort((a, b) => a.rangeOffset - b.rangeOffset ||
    Number(a.text === '{}') - Number(b.text === '{}'));
  const ranges = new Map();
  let shift = 0;
  for (let i = 0; i < edits.length; i++) {
    const open = edits[i];
    if (braces && /^[ \t]*$/.test(open.text)) {
      // VS Code can reindent a line and insert the pair in one operation.
      shift += open.text.length - open.rangeLength;
      continue;
    }
    if (open.rangeLength) return;
    const start = open.rangeOffset + shift + 1;
    if (braces) {
      if (open.text !== '{}') return;
      ranges.set(start, start);
    } else {
      const close = edits[++i];
      if (!close || close.rangeLength || open.text.length !== 1 || close.text.length !== 1 ||
          !pairs.has(open.text + close.text) || close.rangeOffset <= open.rangeOffset) return;
      ranges.set(start, close.rangeOffset + shift + 1);
    }
    shift += 2;
  }
  if (ranges.size === count) return { braces, ranges };
}

function trackPairs(vscode) {
  const { window, workspace, Selection } = vscode;
  let pending;
  function clear() {
    clearTimeout(pending?.timer);
    pending = undefined;
  }

  function changed({ document, contentChanges, reason }) {
    const editor = window.activeTextEditor;
    if (editor?.document !== document || !contentChanges.length) return;
    clear();
    if (reason != null) return;
    const match = matchPairs(contentChanges, editor.selections.length, document.languageId);
    if (!match) return;
    const config = workspace.getConfiguration('redPandaEditor', document);
    if (!config.get('enabled', true)) return;
    if (match.braces && workspace.getConfiguration('editor', document)
      .get('autoClosingBrackets') === 'never') return;
    // A paste of "{}" ends outside the pair. Wait for VS Code's actual
    // selection event instead of assuming the caret moved with the text.
    pending = { editor, version: document.version, ...match, timer: setTimeout(clear, 300) };
  }

  function selected({ textEditor: editor, selections, kind }) {
    if (!pending || editor !== pending.editor) return;
    const { version, ranges, braces } = pending;
    clear();
    const { document } = editor;
    if (editor !== window.activeTextEditor || document.version !== version ||
        kind === vscode.TextEditorSelectionChangeKind.Mouse || selections.length !== ranges.size ||
        !selections.every(s => ranges.get(document.offsetAt(s.start)) === document.offsetAt(s.end))) return;
    if (!braces) {
      editor.selections = selections.map(s => {
        const after = s.end.translate(0, 1);
        return new Selection(after, after);
      });
      return;
    }
    const positions = selections.map(s => s.end)
      .filter(p => needsSemicolon(document, p, editor.options));
    if (!positions.length) return;
    editor.edit(builder => {
      for (const p of positions) builder.insert(p.translate(0, 1), ';');
    }, { undoStopBefore: false, undoStopAfter: true }).then(undefined, error => {
      console.warn('Red Panda Editor could not finish the declaration.', error);
    });
  }

  return [
    workspace.onDidChangeTextDocument(changed),
    window.onDidChangeTextEditorSelection(selected),
    window.onDidChangeActiveTextEditor(clear),
    { dispose: clear }
  ];
}

module.exports = { trackPairs, needsSemicolon, matchPairs };
