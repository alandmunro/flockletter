declare module 'css-tree' {
  export interface CssLocation {
    source: string;
    start: { offset: number; line: number; column: number };
    end: { offset: number; line: number; column: number };
  }

  export interface CssList<T> {
    readonly size: number;
    forEach(fn: (item: T) => void): void;
    toArray(): T[];
    fromArray(items: T[]): CssList<T>;
    appendData(item: T): void;
  }

  export interface CssNode {
    type: string;
    loc?: CssLocation | null;
    name?: string;
    property?: string;
    important?: boolean | string;
    prelude?: CssNode | null;
    block?: CssNode | null;
    value?: CssNode | string;
    children?: CssList<CssNode>;
  }

  export interface ParseOptions {
    context?: 'stylesheet' | 'declarationList' | 'rule' | 'selectorList' | 'value';
    positions?: boolean;
    parseCustomProperty?: boolean;
    parseAtrulePrelude?: boolean;
    parseRulePrelude?: boolean;
    parseValue?: boolean;
    onParseError?: (error: Error & { formattedMessage?: string }) => void;
  }

  export function parse(text: string, options?: ParseOptions): CssNode;
  export function generate(node: CssNode): string;
  export function walk(
    node: CssNode,
    options: ((node: CssNode) => void) | { enter?: (node: CssNode) => void; leave?: (node: CssNode) => void },
  ): void;
  export function toPlainObject(node: CssNode): unknown;
}
