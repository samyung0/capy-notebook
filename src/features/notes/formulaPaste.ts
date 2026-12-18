import { createSlatePlugin, KEYS } from 'platejs';
import { formulaClipboard } from '@/features/materials/formulaClipboard';
import { mathTokensToValue } from '@/features/questions/mathTextValue';
import { ANSWER_CLIPBOARD_TYPE } from '@/features/workspace/chat/answerClipboard';

/** Native fragments retain block IDs, links, marks and media. A question
 * field that only accepts inline math must also adapt a copied display. */
export const formulaPastePlugin = (target: 'note' | 'question' | 'inline') =>
  createSlatePlugin({
    key: 'capy-formula-paste',
  }).overrideEditor(({ editor, tf: { insertData } }) => ({
    transforms: {
      insertData(data) {
        const html = data.getData('text/html');
        const native =
          data.getData('application/x-slate-fragment') ||
          html.includes('data-slate-fragment=');
        const block = editor.api.block()?.[0].type;
        if (
          (native && target !== 'inline') ||
          block === KEYS.codeBlock ||
          block === KEYS.codeLine ||
          (target === 'note' && data.getData(ANSWER_CLIPBOARD_TYPE))
        ) {
          return insertData(data);
        }
        const tokens = formulaClipboard(data);
        if (!tokens) return insertData(data);
        // Keep Markdown headings, images and lists in a mixed note paste.
        if (
          target === 'note' &&
          !html &&
          tokens.length > 1 &&
          editor.plugins[KEYS.markdown]
        ) {
          const markdown = new DataTransfer();
          markdown.setData(
            'text/plain',
            tokens
              .map(({ type, value }) => {
                if (type === 'inline') return '$' + value + '$';
                if (type === 'display') return '\n\n$$\n' + value + '\n$$\n\n';
                return value;
              })
              .join('')
          );
          return insertData(markdown);
        }
        if (target === 'inline') {
          for (const token of tokens)
            if (token.type === 'display') token.type = 'inline';
        }
        editor.tf.insertFragment(mathTokensToValue(tokens));
      },
    },
  }));
