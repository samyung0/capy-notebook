import type * as RichTextEffects from '@blocksuite/affine-rich-text/effects';
import type RemarkMath from 'remark-math';

export * from './adapters';
export * from './command';
export * from './inline-spec';
export { setLatexNodeLoader, setLatexOptions } from './latex-node/options';
export * from './markdown';

declare type _GLOBAL_ = typeof RichTextEffects | typeof RemarkMath;
