'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { trackPairs, needsSemicolon, matchPairs } = require('../src/pairs');
const { planWrap, planNewLine } = require('../src/editing');
const { CppIndent } = require('../src/cpp');

const options = { tabSize: 4, insertSpaces: true };

function checkHeader(prefix, suffix = '') {
  const lines = prefix.split('\n');
  const line = lines.length - 1;
  const character = lines[line].length + 1;
  lines[line] += '{}' + suffix;
  const document = { version: 1, lineAt: n => ({ text: lines[n] }) };
  return needsSemicolon(document, { line, character }, options);
}

test('declarations include templates, inheritance, nested, anonymous and attributed types', () => {
  for (const header of ['struct', 'struct Node ', 'typedef struct ', 'class C', 'class 中文名 ',
    'template<class T> struct Box', 'template<> class Box<int> final',
    'struct alignas(16) S ', 'class [[nodiscard]] A', 'struct ns::Outer<T>::Inner',
    'class Outer {\n  public:\n    struct Node\n    ', 'struct A /* complete */ ',
    'template<typename T>\nclass Box final\n  : public Base<T>,\n    private Other\n',
    'namespace foo { class Bar // comment\n']) {
    assert.equal(checkHeader(header), true, header);
  }
  assert.equal(checkHeader('struct Node ', ' // fields'), true);
  assert.equal(checkHeader('class Outer { struct Node ', '};'), true);
});

test('avoid a duplicate semicolon and preserve a following declarator', () => {
  for (const tail of [';', '  ;', ' /* note */ ;', ' value;', ' *ptr;', ', more']) {
    assert.equal(checkHeader('struct S ', tail), false, tail);
  }
});

test('functions, variables, enum class, comments, macros and literals stay unchanged', () => {
  for (const header of ['void f() ', 'struct R make() ', 'template<class T> void f() ',
    'struct A a', 'struct A a[]', 'struct X<T> x', 'struct A* p = ', 'class B b',
    'struct S; if (ok) ', 'enum class E ', 'enum\nstruct E ', 'union U ', 'class A { void f() ',
    'struct A {\n    ', 'struct A // ', 'struct A /* ', '// struct S ', '/* class T ',
    'auto s = "struct S ', 'auto s = R"tag(\nclass C ', '#define X struct Y ',
    '#define DECL \\\n  class Y ', 'auto f = [] ', 'structural ', 'myclass ']) {
    assert.equal(checkHeader(header), false, header);
  }
});

test('Enter expands the pair with the semicolon outside the edited range', () => {
  const plan = planNewLine(new CppIndent(options), 'class C {', '};');
  assert.equal(plan.before + '|' + plan.after + '};', '\n    |\n};');
});

test('smart multiline wrapping puts the caret before a terminator or preserved comment', () => {
  for (const [prefix, selected, suffix, after] of [
    ['struct C ', 'int a;\nint b;', '', ';'],
    ['if (x) ', 'f();\ng(); // }', ' note', ' // }'],
    ['if (x) ', 'f();\ng();', '', '']
  ]) {
    const plan = planWrap(new CppIndent(options), prefix, selected, suffix);
    const caret = plan.caret ?? plan.text.length;
    assert.equal(plan.text[caret - 1], '}');
    assert.equal(plan.text.slice(caret), after);
  }
});

const change = (rangeOffset, text, rangeLength = 0) => ({ rangeOffset, text, rangeLength });
const point = offset => ({ character: offset, line: 0, translate: (_, n) => point(offset + n) });
class Selection {
  constructor(start, end) { this.start = start; this.end = end; }
}
const range = (a, b = a) => new Selection(point(a), point(b));

// Drive the document and selection listeners separately, as the extension
// host does. Offsets include both UTF-16 code units and CRLF characters.
function simulate(text, count = 1, settings = {}, languageId = 'cpp') {
  const document = { version: 1, languageId, lineAt: () => ({ text }), offsetAt: p => p.character };
  const edits = [];
  const editor = {
    document, options, selections: Array(count).fill(range(0)),
    async edit(apply, undo) {
      apply({ insert: (p, value) => edits.push([p.character, value, undo]) });
      return true;
    }
  };
  const events = {};
  const on = name => cb => { events[name] = cb; return { dispose() {} }; };
  const subs = trackPairs({
    Selection, TextEditorSelectionChangeKind: { Mouse: 2 },
    window: { activeTextEditor: editor, onDidChangeTextEditorSelection: on('select'),
      onDidChangeActiveTextEditor: on('switch') },
    workspace: { onDidChangeTextDocument: on('change'),
      getConfiguration: () => ({ get: (key, fallback) => settings[key] ?? fallback }) }
  });
  return {
    editor, edits, document,
    change(contentChanges, reason) { events.change({ document, contentChanges, reason }); },
    select(selections, kind) {
      editor.selections = selections;
      events.select({ textEditor: editor, selections, kind });
      return editor.selections.map(s => [s.start.character, s.end.character]);
    },
    switch: events.switch,
    dispose() { subs.forEach(sub => sub.dispose()); }
  };
}

test('native wrapping collapses exactly the inner selection, including other languages', () => {
  for (const [left, right] of ['()', '[]', '{}', '<>', '""', "''", '``', '“”']) {
    const body = '😀\r\nabc';
    const end = 1 + body.length;
    const sim = simulate(left + body + right + 'tail', 1, {}, 'javascript');
    sim.change([change(body.length, right), change(0, left)]);
    assert.deepEqual(sim.select([range(1, end)]), [[end + 1, end + 1]]);
    assert.deepEqual(sim.select([range(1, end)]), [[1, end]], 'manual reselection');
    assert.deepEqual(sim.edits, []);
  }
});

test('multi-selection preserves primary cursor order and previous pair offsets', () => {
  const sim = simulate('(foo) + (bar)', 2);
  sim.change([change(9, ')'), change(6, '('), change(3, ')'), change(0, '(')]);
  assert.deepEqual(sim.select([range(9, 12), range(1, 4)]), [[13, 13], [5, 5]]);
});

test('do not move selections after undo/redo, unrelated edits, mouse clicks or editor changes', () => {
  for (const mode of ['undo', 'redo', 'stale', 'mouse', 'switch', 'mismatch', 'disabled', 'edit']) {
    const sim = simulate('[abc]', 1, { enabled: mode !== 'disabled' });
    sim.change([change(3, ']'), change(0, '[')], { undo: 1, redo: 2 }[mode]);
    if (mode === 'switch') sim.switch();
    if (mode === 'stale') sim.document.version++;
    if (mode === 'edit') sim.change([change(2, 'x')]);
    const end = mode === 'mismatch' ? 3 : 4;
    assert.deepEqual(sim.select([range(1, end)], mode === 'mouse' ? 2 : undefined), [[1, end]], mode);
    sim.dispose();
  }
  assert.equal(matchPairs([change(0, '('), change(3, ']')], 1, 'cpp'), undefined);
  assert.equal(matchPairs([change(0, '"', 1), change(3, '"')], 1, 'cpp'), undefined);
});

test('only actual brace completion adds a semicolon, joined to the original undo step', () => {
  for (const [text, lang, config, caret, inserted] of [
    ['struct A {}', 'cpp', {}, 10, true], ['struct A {}', 'c', {}, 10, true],
    ['struct A {}', 'cpp', {}, 11, false], ['struct A {};', 'cpp', {}, 10, false],
    ['struct A {}', 'plaintext', {}, 10, false], ['struct A {}', 'cpp', { enabled: false }, 10, false],
    ['struct A {}', 'cpp', { autoClosingBrackets: 'never' }, 10, false]
  ]) {
    const sim = simulate(text, 1, config, lang);
    sim.change([change(9, '{}')]);
    assert.deepEqual(sim.select([range(caret)]), [[caret, caret]]);
    assert.deepEqual(sim.edits, inserted ? [[11, ';', { undoStopBefore: false, undoStopAfter: true }]] : []);
  }
  assert.equal(matchPairs([change(9, '{')], 1, 'cpp'), undefined);
  assert.equal(matchPairs([change(9, '{}', 2)], 1, 'cpp'), undefined);
  assert.deepEqual([...matchPairs([change(4, '{}'), change(0, '  ', 4)], 1, 'cpp').ranges], [[3, 3]]);
  assert.deepEqual([...matchPairs([change(0, '{}'), change(0, '  ')], 1, 'cpp').ranges], [[3, 3]]);
  assert.deepEqual([...matchPairs([change(14, '{}'), change(3, '{}')], 2, 'cpp').ranges], [[4, 4], [17, 17]]);
});
