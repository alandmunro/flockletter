import * as cssTree from 'css-tree';
import { parse, serialize, type DefaultTreeAdapterTypes as Tree } from 'parse5';
import { limits, type Campaign, type Gap } from '../shared/contracts.js';
import {
  IMPORTED_HTML_ASSET_MARKER_PREFIX,
  IMPORTED_HTML_CANONICAL_BYTES,
  IMPORTED_HTML_MAX_IMAGES,
  IMPORTED_HTML_SANITIZER_VERSION,
  IMPORTED_HTML_SOURCE_BYTES,
  IMPORTED_HTML_TEXT_BYTES,
  IMPORTED_HTML_UNSUBSCRIBE_MARKER,
  IMPORTED_HTML_UNSUBSCRIBE_PREVIEW_HREF,
  IMPORTED_HTML_UNSUBSCRIBE_TEXT_MARKER,
  importedHtmlProblem,
  utf8ByteLength,
  type ImportedHtmlDocument,
} from '../shared/imported-html.js';
import { hasPrivateNewsletterReference } from '../shared/newsletter-import.js';
import { digest, escapeHtml, inspectImage, safeLink } from './content.js';
import { AppError } from './errors.js';

const MAX_NODES = 15_000;
const MAX_DEPTH = 64;
const MAX_CSS_RULES = 1_000;
const MAX_CSS_DECLARATIONS = 10_000;
const MAX_PARSE_MS = 2_000;
const MAX_WARNINGS = 80;

export type ImportedHtmlWarning = { code: string; location: string; message: string };

export type ExtractedHtmlImage = {
  marker: string;
  sha256: string;
  mime: string;
  width: number;
  height: number;
  bytes: Buffer;
  alt: string;
  placements: number;
  suggestedName: string;
};

export type ImportedHtmlAnalysis = {
  canonicalHtml: string;
  plainText: string;
  sanitizerVersion: string;
  originalFilename: string;
  originalSha256: string;
  tableCount: number;
  canonicalBytes: number;
  unsubscribeSlot: 'inline' | 'append';
  unsubscribeNotice: string;
  suggestions: { title?: string; subject?: string; preheader?: string; replyTo?: string };
  warnings: ImportedHtmlWarning[];
  images: ExtractedHtmlImage[];
  placementCount: number;
};

const DROP_SUBTREE_TAGS = new Set([
  'script',
  'noscript',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'option',
  'optgroup',
  'svg',
  'math',
  'canvas',
  'video',
  'audio',
  'source',
  'track',
  'link',
  'base',
  'template',
  'portal',
  'dialog',
]);

const ALLOWED_TAGS = new Set([
  'html',
  'head',
  'meta',
  'title',
  'style',
  'body',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'td',
  'th',
  'colgroup',
  'col',
  'caption',
  'center',
  'div',
  'p',
  'section',
  'article',
  'header',
  'footer',
  'main',
  'aside',
  'blockquote',
  'figure',
  'figcaption',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'li',
  'dl',
  'dt',
  'dd',
  'hr',
  'pre',
  'address',
  'span',
  'a',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'small',
  'sub',
  'sup',
  'code',
  'br',
  'wbr',
  'img',
  'font',
]);

const SAFE_META_NAMES = new Set([
  'viewport',
  'color-scheme',
  'supported-color-schemes',
  'x-apple-disable-message-reformatting',
  'format-detection',
]);

const SAFE_ROLES = new Set(['presentation', 'none', 'img', 'region', 'banner', 'contentinfo', 'main']);

const ALLOWED_CSS_PROPERTIES = new Set([
  'display',
  'width',
  'min-width',
  'max-width',
  'height',
  'min-height',
  'max-height',
  'margin',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'padding',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'box-sizing',
  'overflow',
  'overflow-x',
  'overflow-y',
  'vertical-align',
  'float',
  'clear',
  'visibility',
  'opacity',
  'table-layout',
  'border-collapse',
  'border-spacing',
  'empty-cells',
  'direction',
  'background',
  'background-color',
  'border',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'border-width',
  'border-style',
  'border-color',
  'border-top-width',
  'border-right-width',
  'border-bottom-width',
  'border-left-width',
  'border-top-style',
  'border-right-style',
  'border-bottom-style',
  'border-left-style',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'border-radius',
  'border-top-left-radius',
  'border-top-right-radius',
  'border-bottom-right-radius',
  'border-bottom-left-radius',
  'color',
  'font',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'font-variant',
  'line-height',
  'letter-spacing',
  'word-spacing',
  'text-align',
  'text-decoration',
  'text-decoration-line',
  'text-decoration-color',
  'text-decoration-style',
  'text-transform',
  'text-indent',
  'white-space',
  'word-break',
  'overflow-wrap',
  'word-wrap',
  'hyphens',
  'list-style',
  'list-style-type',
  'list-style-position',
  '-webkit-text-size-adjust',
  '-ms-text-size-adjust',
  'mso-hide',
  'mso-line-height-rule',
  'mso-table-lspace',
  'mso-table-rspace',
  '-ms-interpolation-mode',
]);

const ALLOWED_CSS_FUNCTIONS = new Set(['rgb', 'rgba', 'hsl', 'hsla']);
const ALLOWED_PSEUDO_CLASSES = new Set([
  'hover',
  'visited',
  'active',
  'focus',
  'first-child',
  'last-child',
  'first-of-type',
  'last-of-type',
]);
const ALLOWED_MEDIA_FEATURES = new Set([
  'max-width',
  'min-width',
  'max-device-width',
  'min-device-width',
  'prefers-color-scheme',
]);
const ALLOWED_MEDIA_IDENTS = new Set(['only', 'screen', 'all', 'and', 'not', 'light', 'dark']);

const RESERVED_MARKER_PATTERN =
  /flockletter-asset:|flockletter-unsubscribe:|\[\[FLOCKLETTER_UNSUBSCRIBE_SLOT\]\]/i;

const DANGEROUS_CSS_TEXT =
  /url\s*\(|image-set\s*\(|expression\s*\(|javascript:|vbscript:|data:|@import|-moz-binding|behavior\s*:|<\/style|\{\{|\}\}/i;

const SAFE_COLOR_ATTR = /^(?:#[0-9a-f]{3}|#[0-9a-f]{6}|[a-z]{3,20})$/i;
const SAFE_DIMENSION_ATTR = /^\d+(?:\.\d+)?(?:px|%)?$/i;
const SAFE_INT_ATTR = /^\d{1,5}$/;
const SAFE_ALIGN_ATTR = /^(?:left|center|right|justify)$/i;
const SAFE_VALIGN_ATTR = /^(?:top|middle|bottom|baseline)$/i;
const SAFE_IDENT_LIST = /^[A-Za-z0-9_ -]{1,200}$/;

const MIME_EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

function isElement(node: Tree.Node): node is Tree.Element {
  return 'tagName' in node;
}

function isTextNode(node: Tree.Node): node is Tree.TextNode {
  return node.nodeName === '#text' && 'value' in node;
}

function isCommentNode(node: Tree.Node): node is Tree.CommentNode {
  return node.nodeName === '#comment' && 'data' in node;
}

function getAttr(el: Tree.Element, name: string): string | undefined {
  return el.attrs.find((a) => a.name.toLowerCase() === name)?.value;
}

function textContent(node: Tree.Node): string {
  if (isTextNode(node)) return node.value;
  if ('childNodes' in node && Array.isArray(node.childNodes)) {
    return node.childNodes.map(textContent).join('');
  }
  return '';
}

function hasPrivateLink(href: string): boolean {
  if (/^(?:library-file|project-file|page|blob|data|javascript|vbscript|file):/i.test(href.trim())) {
    return true;
  }
  return hasPrivateNewsletterReference(href);
}

function isHiddenPreheaderStyle(style: string): boolean {
  const lower = style.toLowerCase();
  return (
    /display\s*:\s*none/.test(lower) ||
    (/max-height\s*:\s*0/.test(lower) && /overflow\s*:\s*hidden/.test(lower)) ||
    /mso-hide\s*:\s*all/.test(lower)
  );
}

function createElement(
  tagName: string,
  attrs: Array<{ name: string; value: string }>,
  childNodes: Tree.ChildNode[] = [],
): Tree.Element {
  const el: Tree.Element = {
    nodeName: tagName,
    tagName,
    attrs,
    namespaceURI: 'http://www.w3.org/1999/xhtml' as Tree.Element['namespaceURI'],
    childNodes: [],
    parentNode: null,
  };
  for (const child of childNodes) {
    child.parentNode = el;
    el.childNodes.push(child);
  }
  return el;
}

function createText(value: string): Tree.TextNode {
  return { nodeName: '#text', value, parentNode: null };
}

class CssBudget {
  rules = 0;
  declarations = 0;
  readonly startedAt = Date.now();
  checkTime() {
    if (Date.now() - this.startedAt > MAX_PARSE_MS) {
      throw new AppError(422, 'html_too_complex', 'HTML or CSS processing exceeded the complexity budget.');
    }
  }
}

function isSafeDeclarationValue(node: cssTree.CssNode): boolean {
  let safe = true;
  cssTree.walk(node, (child) => {
    if (!safe) return;
    if (child.type === 'Url' || child.type === 'Raw') {
      safe = false;
      return;
    }
    if (child.type === 'Function') {
      const fn = (child.name ?? '').toLowerCase();
      if (!ALLOWED_CSS_FUNCTIONS.has(fn)) {
        safe = false;
        return;
      }
    }
    if (typeof child.value === 'string' && DANGEROUS_CSS_TEXT.test(child.value)) {
      safe = false;
      return;
    }
    if (typeof child.name === 'string' && DANGEROUS_CSS_TEXT.test(child.name)) {
      safe = false;
    }
  });
  if (!safe) return false;
  const generated = cssTree.generate(node);
  return !DANGEROUS_CSS_TEXT.test(generated);
}

function sanitizeDeclarationList(
  rawCss: string,
  location: string,
  budget: CssBudget,
  warn: (code: string, location: string, message: string) => void,
): string {
  budget.checkTime();
  let hadParseError = false;
  let ast: cssTree.CssNode;
  try {
    ast = cssTree.parse(rawCss, {
      context: 'declarationList',
      parseCustomProperty: false,
      onParseError: () => {
        hadParseError = true;
      },
    });
  } catch {
    warn('css_removed', location, 'Removed unparseable inline CSS.');
    return '';
  }
  if (hadParseError) {
    warn('css_removed', location, 'Removed malformed inline CSS declarations.');
  }
  const kept: string[] = [];
  ast.children?.forEach((node) => {
    budget.checkTime();
    if (++budget.declarations > MAX_CSS_DECLARATIONS) {
      throw new AppError(422, 'html_too_complex', 'CSS declaration count exceeds the supported limit.');
    }
    if (node.type !== 'Declaration' || !node.property || !node.value || typeof node.value === 'string') {
      warn('css_removed', location, 'Removed unsupported inline CSS item.');
      return;
    }
    const prop = node.property.toLowerCase();
    if (!ALLOWED_CSS_PROPERTIES.has(prop)) {
      warn('css_property_removed', location, `Removed unsupported CSS property "${prop}".`);
      return;
    }
    if (!isSafeDeclarationValue(node.value)) {
      warn('css_value_removed', location, `Removed unsafe CSS value for "${prop}".`);
      return;
    }
    const generated = cssTree.generate(node);
    if (DANGEROUS_CSS_TEXT.test(generated)) {
      warn('css_value_removed', location, `Removed unsafe CSS declaration for "${prop}".`);
      return;
    }
    kept.push(generated);
  });
  return kept.join(';');
}

function isSafeSelectorList(prelude: cssTree.CssNode | null | undefined): boolean {
  if (!prelude || prelude.type !== 'SelectorList') return false;
  let safe = true;
  cssTree.walk(prelude, (child) => {
    if (!safe) return;
    switch (child.type) {
      case 'SelectorList':
      case 'Selector':
      case 'TypeSelector':
      case 'ClassSelector':
      case 'IdSelector':
      case 'Combinator':
      case 'WhiteSpace':
        return;
      case 'PseudoClassSelector':
        if (!ALLOWED_PSEUDO_CLASSES.has((child.name ?? '').toLowerCase())) safe = false;
        return;
      default:
        safe = false;
    }
  });
  if (!safe) return false;
  const serialized = cssTree.generate(prelude);
  return !DANGEROUS_CSS_TEXT.test(serialized) && !RESERVED_MARKER_PATTERN.test(serialized);
}

function isSafeMediaPrelude(prelude: cssTree.CssNode | null | undefined): boolean {
  if (!prelude || prelude.type !== 'AtrulePrelude') return false;
  let safe = true;
  cssTree.walk(prelude, (child) => {
    if (!safe) return;
    const raw = child as cssTree.CssNode & {
      kind?: string;
      modifier?: string | null;
      mediaType?: string | null;
    };
    switch (child.type) {
      case 'AtrulePrelude':
      case 'MediaQueryList':
      case 'Dimension':
      case 'Number':
      case 'Ratio':
      case 'WhiteSpace':
        return;
      case 'MediaQuery': {
        const mod = raw.modifier?.toLowerCase();
        const media = raw.mediaType?.toLowerCase();
        if (mod && mod !== 'only' && mod !== 'not') safe = false;
        if (media && media !== 'screen' && media !== 'all') safe = false;
        return;
      }
      case 'Condition':
        if (raw.kind !== 'media') safe = false;
        return;
      case 'Feature':
      case 'FeatureRange':
      case 'MediaFeature':
        if (raw.kind && raw.kind !== 'media') {
          safe = false;
          return;
        }
        if (!ALLOWED_MEDIA_FEATURES.has((child.name ?? '').toLowerCase())) safe = false;
        return;
      case 'Identifier':
        if (!ALLOWED_MEDIA_IDENTS.has((child.name ?? '').toLowerCase())) safe = false;
        return;
      default:
        safe = false;
    }
  });
  if (!safe) return false;
  const serialized = cssTree.generate(prelude);
  return !DANGEROUS_CSS_TEXT.test(serialized) && serialized.trim().length > 0;
}

function sanitizeStyleRule(
  rule: cssTree.CssNode,
  location: string,
  budget: CssBudget,
  warn: (code: string, location: string, message: string) => void,
): string | null {
  budget.checkTime();
  if (++budget.rules > MAX_CSS_RULES) {
    throw new AppError(422, 'html_too_complex', 'Stylesheet rule count exceeds the supported limit.');
  }
  if (!isSafeSelectorList(rule.prelude) || !rule.block || rule.block.type !== 'Block') {
    warn('css_rule_removed', location, 'Removed unsupported CSS selector or rule.');
    return null;
  }
  const declarations: string[] = [];
  rule.block.children?.forEach((child) => {
    budget.checkTime();
    if (++budget.declarations > MAX_CSS_DECLARATIONS) {
      throw new AppError(422, 'html_too_complex', 'CSS declaration count exceeds the supported limit.');
    }
    if (child.type !== 'Declaration' || !child.property || !child.value || typeof child.value === 'string') {
      warn('css_removed', location, 'Removed unsupported CSS declaration inside rule.');
      return;
    }
    const prop = child.property.toLowerCase();
    if (!ALLOWED_CSS_PROPERTIES.has(prop)) {
      warn('css_property_removed', location, `Removed unsupported CSS property "${prop}".`);
      return;
    }
    if (!isSafeDeclarationValue(child.value)) {
      warn('css_value_removed', location, `Removed unsafe CSS value for "${prop}".`);
      return;
    }
    const generated = cssTree.generate(child);
    if (DANGEROUS_CSS_TEXT.test(generated)) {
      warn('css_value_removed', location, `Removed unsafe CSS declaration for "${prop}".`);
      return;
    }
    declarations.push(generated);
  });
  if (!declarations.length) return null;
  const selector = cssTree.generate(rule.prelude!);
  return `${selector}{${declarations.join(';')}}`;
}

function sanitizeStylesheet(
  rawCss: string,
  location: string,
  budget: CssBudget,
  warn: (code: string, location: string, message: string) => void,
): string {
  budget.checkTime();
  let hadParseError = false;
  let ast: cssTree.CssNode;
  try {
    ast = cssTree.parse(rawCss, {
      context: 'stylesheet',
      parseCustomProperty: false,
      onParseError: () => {
        hadParseError = true;
      },
    });
  } catch {
    warn('css_removed', location, 'Removed unparseable <style> block.');
    return '';
  }
  if (hadParseError) {
    warn('css_removed', location, 'Removed malformed CSS inside <style>.');
  }
  const blocks: string[] = [];
  ast.children?.forEach((node) => {
    budget.checkTime();
    if (node.type === 'Rule') {
      const rule = sanitizeStyleRule(node, location, budget, warn);
      if (rule) blocks.push(rule);
      return;
    }
    if (node.type === 'Atrule') {
      const name = (node.name ?? '').toLowerCase();
      if (name !== 'media' || !isSafeMediaPrelude(node.prelude) || !node.block) {
        warn('css_atrule_removed', location, `Removed unsupported CSS @${name || 'at-rule'} rule.`);
        return;
      }
      const innerRules: string[] = [];
      node.block.children?.forEach((child) => {
        if (child.type === 'Rule') {
          const rule = sanitizeStyleRule(child, location, budget, warn);
          if (rule) innerRules.push(rule);
        } else {
          warn('css_atrule_removed', location, 'Removed unsupported nested rule inside @media.');
        }
      });
      if (innerRules.length) {
        const prelude = cssTree.generate(node.prelude!);
        // Keep a newline before the closing brace so "}}" never appears in template-checked HTML.
        blocks.push(`@media ${prelude}{\n${innerRules.join('\n')}\n}`);
      }
      return;
    }
    warn('css_removed', location, 'Removed unsupported CSS block.');
  });
  return blocks.join('\n');
}

function findDirectChild(parent: Tree.Node, tagName: string): Tree.Element | undefined {
  if (!('childNodes' in parent) || !Array.isArray(parent.childNodes)) return undefined;
  return parent.childNodes.find((n): n is Tree.Element => isElement(n) && n.tagName === tagName);
}

function parseSubjectComment(comment: string): { subject?: string; replyTo?: string } {
  const trimmed = comment.trim();
  const subjectMatch = /^Subject:\s*(.+)$/i.exec(trimmed);
  if (!subjectMatch) return {};
  const body = subjectMatch[1]!.trim();
  const replySplit = /\s*\|\s*Reply-to:\s*/i;
  const parts = body.split(replySplit);
  const subject = parts[0]?.trim();
  const replyRaw = parts[1]?.trim();
  const replyTo = replyRaw && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(replyRaw) ? replyRaw : undefined;
  return {
    ...(subject ? { subject } : {}),
    ...(replyTo ? { replyTo } : {}),
  };
}

function hasFooterContext(node: Tree.Element): boolean {
  const lower = textContent(node).toLowerCase();
  return (
    /opted in|receiving this|po box|p\.o\. box|forwarded to you|mailing address|update your preferences/.test(lower) ||
    node.tagName === 'footer'
  );
}

function isPrecededByUnsubscribeComment(node: Tree.ChildNode): boolean {
  const parent = node.parentNode;
  if (!parent || !('childNodes' in parent)) return false;
  const siblings = parent.childNodes;
  const idx = siblings.indexOf(node);
  for (let i = idx - 1; i >= 0; i--) {
    const prev = siblings[i]!;
    if (isTextNode(prev) && !prev.value.trim()) continue;
    if (isCommentNode(prev)) return /unsubscribe/i.test(prev.data);
    return false;
  }
  return false;
}

function findUnsubscribePlaceholder(body: Tree.Element): Tree.Element | null {
  const candidates: Tree.Element[] = [];
  function walk(node: Tree.Node, insideLink: boolean, ancestorFooterContext: boolean) {
    if (!isElement(node)) return;
    const nowInLink = insideLink || node.tagName === 'a';
    const nextFooterContext =
      ancestorFooterContext ||
      node.tagName === 'footer' ||
      ((node.tagName === 'td' || node.tagName === 'div') && hasFooterContext(node));
    const hasChildElements = node.childNodes.some(isElement);
    if (
      !nowInLink &&
      !hasChildElements &&
      (node.tagName === 'span' || node.tagName === 'p' || node.tagName === 'div')
    ) {
      const label = textContent(node).trim();
      if (
        /^unsubscribe(?:\s+here|\s+from\s+this\s+newsletter)?\.?$/i.test(label) &&
        (isPrecededByUnsubscribeComment(node) || nextFooterContext)
      ) {
        candidates.push(node);
        return;
      }
    }
    for (const child of node.childNodes) {
      walk(child, nowInLink, nextFooterContext);
    }
  }
  walk(body, false, false);
  return candidates.length === 1 ? candidates[0]! : null;
}

function findLeadingHiddenPreheader(body: Tree.Element): Tree.Element | null {
  for (const child of body.childNodes) {
    if (isTextNode(child) && !child.value.trim()) continue;
    if (isCommentNode(child)) continue;
    if (isElement(child)) {
      const style = getAttr(child, 'style') ?? '';
      if ((child.tagName === 'div' || child.tagName === 'span') && isHiddenPreheaderStyle(style)) {
        const text = textContent(child).replace(/\s+/g, ' ').trim();
        if (text) return child;
      }
    }
    return null;
  }
  return null;
}

function escapeTemplateBraces(value: string): string {
  return value.replaceAll('{{', '&#123;&#123;').replaceAll('}}', '&#125;&#125;');
}

function generatePlainText(body: Tree.Element, hiddenPreheader: Tree.Element | null): string {
  const lines: string[] = [];
  const blockTags = new Set([
    'p',
    'div',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'li',
    'tr',
    'blockquote',
    'section',
    'article',
    'header',
    'footer',
    'aside',
    'pre',
    'address',
    'hr',
  ]);

  function inline(node: Tree.Node): string {
    if (node === hiddenPreheader) return '';
    if (isTextNode(node)) return node.value.replace(/[ \t\r\n]+/g, ' ');
    if (!isElement(node)) return '';
    const tag = node.tagName;
    if (tag === 'style' || tag === 'script') return '';
    if (tag === 'br') return '\n';
    if (tag === 'img') {
      const alt = (getAttr(node, 'alt') ?? '').replace(/\s+/g, ' ').trim();
      return alt ? `\n${alt}\n` : '';
    }
    if (tag === 'a') {
      const href = getAttr(node, 'href') ?? '';
      if (href === IMPORTED_HTML_UNSUBSCRIBE_MARKER) {
        return `\n${IMPORTED_HTML_UNSUBSCRIBE_TEXT_MARKER}\n`;
      }
      const label = node.childNodes.map(inline).join('').replace(/\s+/g, ' ').trim();
      if (!label) return href;
      return href && href !== label ? `${label} (${href})` : label;
    }
    return node.childNodes.map(inline).join('');
  }

  function hasBlockDescendant(el: Tree.Element): boolean {
    for (const child of el.childNodes) {
      if (child === hiddenPreheader) continue;
      if (isElement(child)) {
        if (blockTags.has(child.tagName) || child.tagName === 'table') return true;
        if (hasBlockDescendant(child)) return true;
      }
    }
    return false;
  }

  function visit(node: Tree.Node) {
    if (node === hiddenPreheader) return;
    if (isTextNode(node)) {
      const trimmed = node.value.replace(/\s+/g, ' ').trim();
      if (trimmed) lines.push(trimmed);
      return;
    }
    if (!isElement(node)) return;
    const tag = node.tagName;
    if (tag === 'style' || tag === 'script') return;
    if (tag === 'hr') {
      lines.push('---');
      return;
    }
    if (tag === 'tr') {
      // If this row only contains simple leaf cells (e.g., index "01 | text"), join cells cleanly.
      const cells = node.childNodes.filter(
        (c): c is Tree.Element => isElement(c) && (c.tagName === 'td' || c.tagName === 'th'),
      );
      if (cells.length > 1 && cells.every((c) => !hasBlockDescendant(c))) {
        const joined = cells
          .map((c) => inline(c).replace(/\s+/g, ' ').trim())
          .filter(Boolean)
          .join(' — ');
        if (joined) lines.push(joined);
        return;
      }
      for (const child of node.childNodes) visit(child);
      return;
    }
    if (tag === 'li') {
      const text = inline(node).replace(/\s+/g, ' ').trim();
      if (text) lines.push(`• ${text}`);
      return;
    }
    if (blockTags.has(tag) && !hasBlockDescendant(node)) {
      const raw = inline(node)
        .split('\n')
        .map((part) => part.replace(/[ \t]+/g, ' ').trim())
        .filter(Boolean)
        .join('\n');
      if (raw) lines.push(raw);
      return;
    }
    if (tag === 'img') {
      const alt = (getAttr(node, 'alt') ?? '').replace(/\s+/g, ' ').trim();
      if (alt) lines.push(alt);
      return;
    }
    if (tag === 'a') {
      const text = inline(node).trim();
      if (text) lines.push(text);
      return;
    }
    // Mixed inline/block container: flush consecutive inline children before descending into blocks.
    let inlineBuf: Tree.Node[] = [];
    const flushInline = () => {
      if (!inlineBuf.length) return;
      const text = inlineBuf
        .map(inline)
        .join('')
        .split('\n')
        .map((part) => part.replace(/[ \t]+/g, ' ').trim())
        .filter(Boolean)
        .join('\n');
      inlineBuf = [];
      if (text) lines.push(text);
    };
    for (const child of node.childNodes) {
      if (child === hiddenPreheader) continue;
      if (isElement(child) && (blockTags.has(child.tagName) || child.tagName === 'table' || hasBlockDescendant(child))) {
        flushInline();
        visit(child);
      } else {
        inlineBuf.push(child);
      }
    }
    flushInline();
  }

  visit(body);
  return lines
    .join('\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function analyzeImportedHtml(input: {
  source: string;
  filename: string;
}): Promise<ImportedHtmlAnalysis> {
  const { source, filename } = input;
  if (!source.trim()) {
    throw new AppError(422, 'invalid_html', 'Supply an HTML newsletter before importing.');
  }
  const sourceBytes = Buffer.byteLength(source, 'utf8');
  if (sourceBytes > IMPORTED_HTML_SOURCE_BYTES) {
    throw new AppError(
      413,
      'source_too_large',
      `HTML source exceeds the 2 MiB UTF-8 limit (${Math.ceil(sourceBytes / 1024)} KiB supplied).`,
    );
  }
  if (/[\p{Cc}\p{Cs}]/u.test(source.replace(/[\n\r\t]/g, ''))) {
    throw new AppError(422, 'invalid_html', 'Remove control characters from the HTML newsletter.');
  }
  if (RESERVED_MARKER_PATTERN.test(source)) {
    throw new AppError(
      422,
      'forged_marker',
      'Remove reserved Flockletter internal markers from the uploaded HTML source.',
    );
  }

  const originalSha256 = digest(Buffer.from(source, 'utf8'));
  const startedAt = Date.now();
  const warnings: ImportedHtmlWarning[] = [];
  const warningDedup = new Set<string>();
  const warn = (code: string, location: string, message: string) => {
    const key = `${code}:${location}:${message}`;
    if (warningDedup.has(key) || warnings.length >= MAX_WARNINGS) return;
    warningDedup.add(key);
    warnings.push({ code, location, message });
  };

  const doc = parse(source, {
    sourceCodeLocationInfo: true,
    scriptingEnabled: false,
  });

  const htmlEl = findDirectChild(doc, 'html');
  const headEl = htmlEl ? findDirectChild(htmlEl, 'head') : undefined;
  const bodyEl = htmlEl ? findDirectChild(htmlEl, 'body') : undefined;
  if (!htmlEl || !headEl || !bodyEl) {
    throw new AppError(422, 'invalid_html', 'Supply a valid HTML document.');
  }

  const suggestions: ImportedHtmlAnalysis['suggestions'] = {};

  // Extract metadata suggestions from <title>, comments, and leading hidden preheader.
  const titleEl = findDirectChild(headEl, 'title');
  if (titleEl) {
    const title = textContent(titleEl).replace(/\s+/g, ' ').trim();
    if (title) suggestions.title = title;
  }
  for (const container of [doc, htmlEl, headEl, bodyEl]) {
    for (const child of container.childNodes) {
      if (!isCommentNode(child)) continue;
      const parsed = parseSubjectComment(child.data);
      if (parsed.subject && !suggestions.subject) suggestions.subject = parsed.subject;
      if (parsed.replyTo && !suggestions.replyTo) suggestions.replyTo = parsed.replyTo;
    }
  }
  const hiddenPreheaderSource = findLeadingHiddenPreheader(bodyEl);
  if (hiddenPreheaderSource) {
    const preheader = textContent(hiddenPreheaderSource).replace(/\s+/g, ' ').trim();
    if (preheader) suggestions.preheader = preheader;
  }

  const unsubscribeSource = findUnsubscribePlaceholder(bodyEl);
  const budget = new CssBudget();
  let nodeCount = 0;
  let tableCount = 0;
  let imagePlacement = 0;
  let totalDecodedImageBytes = 0;
  const extractedBySha = new Map<string, ExtractedHtmlImage>();
  const extractedOrdered: ExtractedHtmlImage[] = [];
  const unresolvedIssues: string[] = [];
  let sanitizedHiddenPreheader: Tree.Element | null = null;
  const slotState: { value: 'inline' | 'append' } = { value: 'append' };

  const loc = (node: Tree.Node) => {
    const line = (node as { sourceCodeLocation?: { startLine?: number } }).sourceCodeLocation?.startLine;
    return line ? `HTML line ${line}` : 'HTML';
  };

  function checkComplexity(depth: number) {
    if (depth > MAX_DEPTH || ++nodeCount > MAX_NODES || Date.now() - startedAt > MAX_PARSE_MS) {
      throw new AppError(
        422,
        'html_too_complex',
        'HTML markup exceeds the supported nesting, node count or processing time limit.',
      );
    }
  }

  async function processImageSrc(
    src: string,
    alt: string,
    placement: number,
    location: string,
  ): Promise<string | null> {
    const trimmed = src.trim();
    if (!trimmed) {
      unresolvedIssues.push(`${location}: Image ${placement} is missing a source.`);
      return null;
    }
    if (!/^data:/i.test(trimmed)) {
      unresolvedIssues.push(
        `${location}: Image ${placement} references an external or unresolved path. Flockletter does not fetch remote images during import.`,
      );
      return null;
    }
    const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/i.exec(trimmed);
    if (!match) {
      const mimeProbe = /^data:([^;,]+)/i.exec(trimmed)?.[1]?.toLowerCase() ?? '';
      if (mimeProbe && !['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(mimeProbe)) {
        throw new AppError(
          422,
          'invalid_image',
          `Image ${placement} (${location}): Only embedded raster JPEG, PNG, WebP or GIF data URIs are supported.`,
        );
      }
      throw new AppError(
        422,
        'invalid_base64',
        `Image ${placement} (${location}): Embedded image must use canonical base64 data URI encoding.`,
      );
    }
    const declaredMime = match[1]!.toLowerCase();
    const base64Data = match[2]!;
    if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(declaredMime)) {
      throw new AppError(
        422,
        'invalid_image',
        `Image ${placement} (${location}): Unsupported embedded image type "${declaredMime}".`,
      );
    }
    if (base64Data.length > Math.ceil(limits.fileBytes / 3) * 4) {
      throw new AppError(
        422,
        'image_size',
        `Image ${placement} (${location}): Embedded image exceeds the 5 MiB per-image limit.`,
      );
    }
    const rawDecoded = Buffer.from(base64Data, 'base64');
    if (!rawDecoded.length || rawDecoded.toString('base64') !== base64Data) {
      throw new AppError(
        422,
        'invalid_base64',
        `Image ${placement} (${location}): Embedded image contains invalid or non-canonical base64 data.`,
      );
    }
    let inspected: Awaited<ReturnType<typeof inspectImage>>;
    try {
      inspected = await inspectImage(base64Data);
    } catch (error) {
      if (error instanceof AppError) {
        throw new AppError(
          error.status,
          error.code,
          `Image ${placement} (${location}): ${error.message}`,
        );
      }
      throw new AppError(
        422,
        'invalid_image',
        `Image ${placement} (${location}): Embedded image bytes could not be decoded.`,
      );
    }
    if (inspected.converted || inspected.mime !== declaredMime) {
      throw new AppError(
        422,
        'invalid_image',
        `Image ${placement} (${location}): Declared MIME type (${declaredMime}) does not match decoded image bytes.`,
      );
    }
    const existing = extractedBySha.get(inspected.sha256);
    if (existing) {
      existing.placements += 1;
      return existing.marker;
    }
    if (extractedOrdered.length >= IMPORTED_HTML_MAX_IMAGES) {
      throw new AppError(
        422,
        'image_limit',
        `Imported HTML supports up to ${IMPORTED_HTML_MAX_IMAGES} distinct embedded images.`,
      );
    }
    totalDecodedImageBytes += inspected.bytes.length;
    if (totalDecodedImageBytes > limits.batchBytes) {
      throw new AppError(
        422,
        'image_size',
        'Total decoded embedded images exceed the 20 MiB campaign media limit.',
      );
    }
    const index = extractedOrdered.length + 1;
    const marker = `${IMPORTED_HTML_ASSET_MARKER_PREFIX}img-${index}`;
    const ext = MIME_EXTENSIONS[inspected.mime] ?? 'bin';
    const baseStem = filename.replace(/\.html?$/i, '').replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 60) || 'newsletter';
    const record: ExtractedHtmlImage = {
      marker,
      sha256: inspected.sha256,
      mime: inspected.mime,
      width: inspected.width,
      height: inspected.height,
      bytes: inspected.bytes,
      alt,
      placements: 1,
      suggestedName: `${baseStem}-photo-${index}.${ext}`,
    };
    extractedBySha.set(inspected.sha256, record);
    extractedOrdered.push(record);
    return marker;
  }

  async function sanitizeElement(el: Tree.Element, depth: number, inHead: boolean): Promise<Tree.ChildNode[]> {
    checkComplexity(depth);
    const tag = el.tagName.toLowerCase();
    const location = loc(el);

    if (DROP_SUBTREE_TAGS.has(tag)) {
      warn('element_removed', location, `Removed disallowed <${tag}> element and its contents.`);
      return [];
    }

    if (el === unsubscribeSource) {
      const styleAttr = getAttr(el, 'style');
      const safeStyle = styleAttr ? sanitizeDeclarationList(styleAttr, location, budget, warn) : '';
      const attrs: Array<{ name: string; value: string }> = [
        { name: 'href', value: IMPORTED_HTML_UNSUBSCRIBE_MARKER },
      ];
      if (safeStyle) attrs.push({ name: 'style', value: safeStyle });
      const classAttr = getAttr(el, 'class');
      if (classAttr && SAFE_IDENT_LIST.test(classAttr)) attrs.push({ name: 'class', value: classAttr.trim() });
      slotState.value = 'inline';
      return [createElement('a', attrs, [createText(textContent(el).trim() || 'Unsubscribe')])];
    }

    if (!ALLOWED_TAGS.has(tag)) {
      warn('element_unwrapped', location, `Unwrapped unsupported <${tag}> element.`);
      const unwrapped: Tree.ChildNode[] = [];
      for (const child of el.childNodes) {
        unwrapped.push(...(await sanitizeChild(child, depth + 1, inHead)));
      }
      return unwrapped;
    }

    if (tag === 'meta') {
      if (!inHead) {
        warn('meta_removed', location, 'Removed <meta> outside <head>.');
        return [];
      }
      const charset = getAttr(el, 'charset');
      if (charset) {
        return [createElement('meta', [{ name: 'charset', value: 'utf-8' }])];
      }
      const httpEquiv = getAttr(el, 'http-equiv');
      if (httpEquiv) {
        warn('meta_removed', location, `Removed unsafe <meta http-equiv="${httpEquiv}">.`);
        return [];
      }
      const name = (getAttr(el, 'name') ?? '').toLowerCase().trim();
      const content = (getAttr(el, 'content') ?? '').trim();
      if (!SAFE_META_NAMES.has(name) || !content || content.length > 200) {
        warn('meta_removed', location, `Removed unsupported <meta name="${name || 'unknown'}">.`);
        return [];
      }
      return [
        createElement('meta', [
          { name: 'name', value: name },
          { name: 'content', value: content },
        ]),
      ];
    }

    if (tag === 'style') {
      const rawCss = textContent(el);
      const cleanCss = sanitizeStylesheet(rawCss, location, budget, warn);
      if (!cleanCss.trim()) return [];
      return [createElement('style', [], [createText(`\n${cleanCss}\n`)])];
    }

    if (tag === 'title') {
      const titleText = textContent(el).replace(/\s+/g, ' ').trim();
      return titleText ? [createElement('title', [], [createText(escapeTemplateBraces(titleText))])] : [];
    }

    if (tag === 'table') tableCount += 1;

    const safeAttrs: Array<{ name: string; value: string }> = [];
    for (const attr of el.attrs) {
      const name = attr.name.toLowerCase();
      const value = attr.value;
      if (name.startsWith('on')) {
        warn('event_handler_removed', location, `Removed event handler "${name}" on <${tag}>.`);
        continue;
      }
      if (RESERVED_MARKER_PATTERN.test(value)) {
        throw new AppError(422, 'forged_marker', `${location}: Reserved internal markers are not allowed in source attributes.`);
      }
      if (name === 'style') {
        const clean = sanitizeDeclarationList(value, location, budget, warn);
        if (clean) safeAttrs.push({ name: 'style', value: clean });
        continue;
      }
      if (name === 'class' || name === 'id') {
        if (SAFE_IDENT_LIST.test(value.trim()) && !/^flockletter-/i.test(value.trim())) {
          safeAttrs.push({ name, value: value.trim() });
        }
        continue;
      }
      if (name === 'lang' && /^[A-Za-z0-9-]{2,24}$/.test(value.trim())) {
        safeAttrs.push({ name, value: value.trim() });
        continue;
      }
      if (name === 'dir' && /^(?:ltr|rtl|auto)$/i.test(value.trim())) {
        safeAttrs.push({ name, value: value.trim().toLowerCase() });
        continue;
      }
      if (name === 'role' && SAFE_ROLES.has(value.trim().toLowerCase())) {
        safeAttrs.push({ name, value: value.trim().toLowerCase() });
        continue;
      }
      if ((name === 'aria-label' || name === 'title') && value.trim().length <= 300) {
        safeAttrs.push({ name, value: escapeTemplateBraces(value.trim()) });
        continue;
      }
      if (name === 'aria-hidden' && /^(?:true|false)$/i.test(value.trim())) {
        safeAttrs.push({ name, value: value.trim().toLowerCase() });
        continue;
      }
      if (
        (tag === 'table' || tag === 'td' || tag === 'th' || tag === 'tr' || tag === 'col' || tag === 'colgroup') &&
        ['width', 'height', 'cellpadding', 'cellspacing', 'border', 'align', 'valign', 'bgcolor', 'colspan', 'rowspan'].includes(name)
      ) {
        const v = value.trim();
        if (
          (name === 'bgcolor' && SAFE_COLOR_ATTR.test(v)) ||
          ((name === 'width' || name === 'height') && SAFE_DIMENSION_ATTR.test(v)) ||
          (['cellpadding', 'cellspacing', 'border', 'colspan', 'rowspan'].includes(name) && SAFE_INT_ATTR.test(v)) ||
          (name === 'align' && SAFE_ALIGN_ATTR.test(v)) ||
          (name === 'valign' && SAFE_VALIGN_ATTR.test(v))
        ) {
          safeAttrs.push({ name, value: v });
        }
        continue;
      }
      if ((tag === 'p' || tag === 'div' || /^h[1-6]$/.test(tag) || tag === 'hr') && name === 'align' && SAFE_ALIGN_ATTR.test(value.trim())) {
        safeAttrs.push({ name, value: value.trim().toLowerCase() });
        continue;
      }
      if (tag === 'a') {
        if (name === 'href') {
          const href = value.trim();
          if (hasPrivateLink(href) || !safeLink(href)) {
            unresolvedIssues.push(
              `${location}: Replace the unsafe, private or non-HTTPS link with a public HTTPS URL.`,
            );
            continue;
          }
          safeAttrs.push({ name: 'href', value: href });
          continue;
        }
        if (name === 'target' && value.trim() === '_blank') {
          safeAttrs.push({ name: 'target', value: '_blank' });
          continue;
        }
      }
      if (tag === 'img') {
        if (name === 'src') {
          imagePlacement += 1;
          const marker = await processImageSrc(value, getAttr(el, 'alt') ?? '', imagePlacement, location);
          if (marker) safeAttrs.push({ name: 'src', value: marker });
          continue;
        }
        if (name === 'alt') {
          safeAttrs.push({ name: 'alt', value: escapeTemplateBraces(value) });
          continue;
        }
        if ((name === 'width' || name === 'height') && SAFE_DIMENSION_ATTR.test(value.trim())) {
          safeAttrs.push({ name, value: value.trim() });
          continue;
        }
        if (name === 'border' && SAFE_INT_ATTR.test(value.trim())) {
          safeAttrs.push({ name, value: value.trim() });
          continue;
        }
        if (name === 'align' && SAFE_ALIGN_ATTR.test(value.trim())) {
          safeAttrs.push({ name, value: value.trim().toLowerCase() });
          continue;
        }
      }
      if (tag === 'ol' && name === 'start' && SAFE_INT_ATTR.test(value.trim())) {
        safeAttrs.push({ name, value: value.trim() });
        continue;
      }
      if (tag === 'font') {
        if (name === 'color' && SAFE_COLOR_ATTR.test(value.trim())) {
          safeAttrs.push({ name, value: value.trim() });
          continue;
        }
        if (name === 'size' && /^[+-]?[1-7]$/.test(value.trim())) {
          safeAttrs.push({ name, value: value.trim() });
          continue;
        }
        if (name === 'face' && /^[A-Za-z0-9 ,'-]{1,120}$/.test(value.trim())) {
          safeAttrs.push({ name, value: value.trim() });
          continue;
        }
      }
      // Drop harmless data-* attributes silently; warn on other unexpected attributes like srcdoc/formaction.
      if (!name.startsWith('data-')) {
        warn('attribute_removed', location, `Removed unsupported attribute "${name}" on <${tag}>.`);
      }
    }

    if (tag === 'a' && safeAttrs.some((a) => a.name === 'href')) {
      safeAttrs.push({ name: 'rel', value: 'noopener noreferrer' });
    }
    if (tag === 'img' && !safeAttrs.some((a) => a.name === 'src')) {
      return [];
    }

    const children: Tree.ChildNode[] = [];
    for (const child of el.childNodes) {
      children.push(...(await sanitizeChild(child, depth + 1, inHead || tag === 'head')));
    }
    const created = createElement(tag, safeAttrs, children);
    if (el === hiddenPreheaderSource) sanitizedHiddenPreheader = created;
    return [created];
  }

  async function sanitizeChild(node: Tree.ChildNode, depth: number, inHead: boolean): Promise<Tree.ChildNode[]> {
    checkComplexity(depth);
    if (isTextNode(node)) {
      if (hasPrivateNewsletterReference(node.value)) {
        unresolvedIssues.push(`${loc(node)}: Remove the private or temporary URL from the newsletter text.`);
      }
      return [createText(escapeTemplateBraces(node.value))];
    }
    if (isCommentNode(node)) {
      return [];
    }
    if (isElement(node)) {
      return sanitizeElement(node, depth, inHead);
    }
    return [];
  }

  const sanitizedHeadChildren: Tree.ChildNode[] = [];
  for (const child of headEl.childNodes) {
    sanitizedHeadChildren.push(...(await sanitizeChild(child, 2, true)));
  }
  if (!sanitizedHeadChildren.some((n) => isElement(n) && n.tagName === 'meta' && getAttr(n, 'charset'))) {
    sanitizedHeadChildren.unshift(createElement('meta', [{ name: 'charset', value: 'utf-8' }]));
  }

  const sanitizedBodyNodes = await sanitizeElement(bodyEl, 1, false);
  const sanitizedBody = sanitizedBodyNodes[0];
  if (!sanitizedBody || !isElement(sanitizedBody)) {
    throw new AppError(422, 'invalid_html', 'HTML document body could not be sanitized.');
  }

  if (unresolvedIssues.length > 0) {
    throw new AppError(
      422,
      'unsupported_resource',
      unresolvedIssues.slice(0, 6).join(' '),
      unresolvedIssues.slice(0, 20),
    );
  }

  const langAttr = getAttr(htmlEl, 'lang');
  const htmlAttrs = langAttr && /^[A-Za-z0-9-]{2,24}$/.test(langAttr.trim())
    ? [{ name: 'lang', value: langAttr.trim() }]
    : [{ name: 'lang', value: 'en' }];
  const sanitizedHtmlEl = createElement('html', htmlAttrs, [
    createElement('head', [], sanitizedHeadChildren),
    sanitizedBody,
  ]);

  const sanitizedDoc: Tree.Document = {
    nodeName: '#document',
    mode: 'no-quirks' as Tree.Document['mode'],
    childNodes: [
      {
        nodeName: '#documentType',
        name: 'html',
        publicId: '',
        systemId: '',
        parentNode: null,
      },
      sanitizedHtmlEl,
    ],
  };
  sanitizedDoc.childNodes.forEach((child) => {
    child.parentNode = sanitizedDoc;
  });

  const canonicalHtml = serialize(sanitizedDoc);
  const canonicalBytes = utf8ByteLength(canonicalHtml);
  if (canonicalBytes > IMPORTED_HTML_CANONICAL_BYTES) {
    throw new AppError(
      422,
      'canonical_too_large',
      `Sanitized HTML exceeds the 256 KiB canonical limit (${Math.ceil(canonicalBytes / 1024)} KiB).`,
    );
  }

  const plainText = generatePlainText(sanitizedBody, sanitizedHiddenPreheader);
  const visiblePlainCheck = plainText.replaceAll(IMPORTED_HTML_UNSUBSCRIBE_TEXT_MARKER, '').trim();
  if (!visiblePlainCheck) {
    throw new AppError(422, 'empty_content', 'Imported HTML must contain visible readable content.');
  }
  if (utf8ByteLength(plainText) > IMPORTED_HTML_TEXT_BYTES) {
    throw new AppError(422, 'canonical_too_large', 'Generated plain-text alternative exceeds 128 KiB.');
  }
  if (Object.values(suggestions).some((v) => v && hasPrivateNewsletterReference(v))) {
    throw new AppError(422, 'unsupported_resource', 'Remove private or temporary URLs from the newsletter metadata.');
  }

  const unsubscribeSlot = slotState.value;
  const unsubscribeNotice =
    unsubscribeSlot === 'inline'
      ? 'The text-only Unsubscribe placeholder in the footer will become Flockletter’s working recipient-specific unsubscribe link when sent.'
      : 'No footer unsubscribe placeholder was found, so Flockletter will append its standard recipient-specific unsubscribe footer when sent.';

  return {
    canonicalHtml,
    plainText,
    sanitizerVersion: IMPORTED_HTML_SANITIZER_VERSION,
    originalFilename: filename.trim(),
    originalSha256,
    tableCount,
    canonicalBytes,
    unsubscribeSlot,
    unsubscribeNotice,
    suggestions,
    warnings,
    images: extractedOrdered,
    placementCount: imagePlacement,
  };
}

export function extractHtmlAssetMarkers(html: string): string[] {
  const doc = parse(html, { scriptingEnabled: false });
  const markers: string[] = [];
  const seen = new Set<string>();
  function walk(node: Tree.Node) {
    if (isElement(node)) {
      if (node.tagName === 'img') {
        const src = getAttr(node, 'src') ?? '';
        if (src.startsWith(IMPORTED_HTML_ASSET_MARKER_PREFIX) && !seen.has(src)) {
          seen.add(src);
          markers.push(src);
        }
      }
      for (const child of node.childNodes) walk(child);
    } else if ('childNodes' in node && Array.isArray(node.childNodes)) {
      for (const child of node.childNodes) walk(child);
    }
  }
  walk(doc);
  return markers;
}

export function verifyStoredImportedHtml(doc: ImportedHtmlDocument): string | null {
  const basic = importedHtmlProblem(doc);
  if (basic) return basic;
  if (/data:image\//i.test(doc.html)) return 'Imported HTML draft must not contain data URIs.';
  const parsed = parse(doc.html, { scriptingEnabled: false });
  let badTag: string | null = null;
  let badAttr: string | null = null;
  const imgMarkers: string[] = [];
  const seenMarkers = new Set<string>();
  let unsubCount = 0;

  function walk(node: Tree.Node) {
    if (badTag || badAttr) return;
    if (isElement(node)) {
      const tag = node.tagName.toLowerCase();
      if (DROP_SUBTREE_TAGS.has(tag)) {
        badTag = tag;
        return;
      }
      for (const attr of node.attrs) {
        const name = attr.name.toLowerCase();
        if (name.startsWith('on')) {
          badAttr = name;
          return;
        }
        if (tag === 'img' && name === 'src') {
          if (!attr.value.startsWith(IMPORTED_HTML_ASSET_MARKER_PREFIX)) {
            badAttr = 'img.src';
            return;
          }
          if (!seenMarkers.has(attr.value)) {
            seenMarkers.add(attr.value);
            imgMarkers.push(attr.value);
          }
        } else if (tag === 'a' && name === 'href' && attr.value === IMPORTED_HTML_UNSUBSCRIBE_MARKER) {
          unsubCount += 1;
        } else if (RESERVED_MARKER_PATTERN.test(attr.value)) {
          badAttr = name;
          return;
        }
      }
      for (const child of node.childNodes) walk(child);
    } else if ('childNodes' in node && Array.isArray(node.childNodes)) {
      for (const child of node.childNodes) walk(child);
    }
  }
  walk(parsed);

  if (badTag) return `Disallowed <${badTag}> element in imported HTML draft.`;
  if (badAttr) return `Invalid or forged attribute "${badAttr}" in imported HTML draft.`;
  if (unsubCount > 1) return 'Imported HTML draft may contain at most one unsubscribe slot.';
  const expectedMarkers = doc.assets.map((a) => a.marker);
  if (
    imgMarkers.length !== expectedMarkers.length ||
    imgMarkers.some((marker, index) => marker !== expectedMarkers[index])
  ) {
    return 'Imported HTML image markers do not match the verified brand asset manifest.';
  }
  return null;
}

export function importedHtmlContentGaps(doc: ImportedHtmlDocument): Gap[] {
  const issue = verifyStoredImportedHtml(doc);
  if (issue) {
    return [
      {
        code: 'imported_html_invalid',
        title: 'Review the imported HTML draft',
        detail: issue,
        area: 'content',
      },
    ];
  }
  if (!doc.text.replaceAll(IMPORTED_HTML_UNSUBSCRIBE_TEXT_MARKER, '').trim()) {
    return [
      {
        code: 'message_incomplete',
        title: 'Add readable newsletter content',
        detail: 'The imported HTML document needs visible text before delivery.',
        area: 'content',
      },
    ];
  }
  return [];
}

const PREVIEW_CSP =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

export function renderImportedHtmlMarkup(input: {
  canonicalHtml: string;
  plainText: string;
  unsubscribeSlot: 'inline' | 'append';
  sourcesByMarker: Map<string, string>;
  target: 'preview' | 'delivery';
  keepUnsubscribeSlot?: boolean;
}): { html: string; text: string } {
  const doc = parse(input.canonicalHtml, { scriptingEnabled: false });
  let replacedUnsubscribe = false;

  function transform(node: Tree.Node) {
    if (isElement(node)) {
      if (node.tagName === 'img') {
        const srcAttr = node.attrs.find((a) => a.name === 'src');
        if (!srcAttr || !srcAttr.value.startsWith(IMPORTED_HTML_ASSET_MARKER_PREFIX)) {
          throw new AppError(422, 'image_unavailable', 'An imported HTML image reference is invalid.');
        }
        const resolved = input.sourcesByMarker.get(srcAttr.value);
        if (!resolved) {
          throw new AppError(422, 'image_unavailable', 'An imported HTML image is unavailable in this brand.');
        }
        srcAttr.value = resolved;
      } else if (node.tagName === 'a') {
        const hrefAttr = node.attrs.find((a) => a.name === 'href');
        if (hrefAttr && hrefAttr.value === IMPORTED_HTML_UNSUBSCRIBE_MARKER) {
          replacedUnsubscribe = true;
          if (input.target === 'preview' || input.keepUnsubscribeSlot === false) {
            hrefAttr.value = IMPORTED_HTML_UNSUBSCRIBE_PREVIEW_HREF;
            node.attrs = node.attrs.filter((a) => a.name !== 'title' && a.name !== 'aria-label');
            node.attrs.push(
              { name: 'title', value: 'Recipient-specific unsubscribe link added when sent' },
              { name: 'aria-label', value: 'Unsubscribe (preview placeholder)' },
            );
          }
        }
      }
      for (const child of node.childNodes) transform(child);
    } else if ('childNodes' in node && Array.isArray(node.childNodes)) {
      for (const child of node.childNodes) transform(child);
    }
  }
  transform(doc);

  const htmlEl = findDirectChild(doc, 'html');
  const headEl = htmlEl ? findDirectChild(htmlEl, 'head') : undefined;
  const bodyEl = htmlEl ? findDirectChild(htmlEl, 'body') : undefined;

  if (input.target === 'preview' && headEl) {
    const cspMeta = createElement('meta', [
      { name: 'http-equiv', value: 'Content-Security-Policy' },
      { name: 'content', value: PREVIEW_CSP },
    ]);
    cspMeta.parentNode = headEl;
    headEl.childNodes.unshift(cspMeta);
  }

  let text = input.plainText;
  if (input.target === 'preview' || input.keepUnsubscribeSlot === false) {
    if (replacedUnsubscribe || text.includes(IMPORTED_HTML_UNSUBSCRIBE_TEXT_MARKER)) {
      text = text.replaceAll(
        IMPORTED_HTML_UNSUBSCRIBE_TEXT_MARKER,
        'Unsubscribe (recipient-specific link added at send time)',
      );
    } else if (input.target === 'preview' && input.unsubscribeSlot === 'append') {
      if (bodyEl) {
        const note = createElement(
          'p',
          [
            { name: 'align', value: 'center' },
            { name: 'style', value: 'text-align:center;font:13px Arial,sans-serif;color:#69515d;margin:16px 0' },
          ],
          [
            createText('Platform footer preview: '),
            createElement(
              'a',
              [
                { name: 'href', value: IMPORTED_HTML_UNSUBSCRIBE_PREVIEW_HREF },
                { name: 'style', value: 'color:#69515d;text-decoration:underline' },
                { name: 'title', value: 'Recipient-specific unsubscribe link added when sent' },
              ],
              [createText('Unsubscribe from this newsletter')],
            ),
          ],
        );
        note.parentNode = bodyEl;
        bodyEl.childNodes.push(note);
      }
      text = `${text}\n\nUnsubscribe from this newsletter (recipient-specific link added at send time)`;
    }
  }

  const html = serialize(doc);
  if (input.target === 'delivery') {
    if (
      html.includes(IMPORTED_HTML_ASSET_MARKER_PREFIX) ||
      /data:image\//i.test(html) ||
      (input.keepUnsubscribeSlot === false && html.includes(IMPORTED_HTML_UNSUBSCRIBE_MARKER))
    ) {
      throw new AppError(422, 'message_invalid', 'Outgoing HTML retained an unresolved internal resource.');
    }
  }
  return { html, text };
}

export function renderImportedHtmlCampaign(
  campaign: Campaign,
  doc: ImportedHtmlDocument,
  images: Array<{ name: string; mime: string; bytes: Buffer; sha256?: string } | { name: string; sha256: string }>,
  options: { target?: 'preview' | 'delivery'; keepUnsubscribeSlot?: boolean } = {},
) {
  const issue = verifyStoredImportedHtml(doc);
  if (issue) throw new AppError(422, 'imported_html_invalid', issue);

  const inferredTarget: 'preview' | 'delivery' =
    options.target ?? (images.length > 0 && !('bytes' in images[0]!) ? 'delivery' : 'preview');

  const sourcesByMarker = new Map<string, string>();
  for (let i = 0; i < doc.assets.length; i++) {
    const manifest = doc.assets[i]!;
    const loaded = images[i];
    if (!loaded) {
      throw new AppError(422, 'image_unavailable', 'A saved imported HTML image is unavailable.');
    }
    const loadedSha = 'bytes' in loaded ? loaded.sha256 ?? digest(loaded.bytes) : loaded.sha256;
    if (loadedSha !== manifest.sha256) {
      throw new AppError(422, 'image_unavailable', 'A saved imported HTML image digest does not match.');
    }
    const src =
      inferredTarget === 'preview' && 'bytes' in loaded
        ? `data:${loaded.mime};base64,${loaded.bytes.toString('base64')}`
        : `cid:${manifest.sha256}`;
    sourcesByMarker.set(manifest.marker, src);
  }

  const rendered = renderImportedHtmlMarkup({
    canonicalHtml: doc.html,
    plainText: doc.text,
    unsubscribeSlot: doc.unsubscribeSlot ?? 'append',
    sourcesByMarker,
    target: inferredTarget,
    keepUnsubscribeSlot: options.keepUnsubscribeSlot,
  });
  return {
    campaignId: campaign.id,
    version: campaign.version,
    html: rendered.html,
    text: rendered.text,
  };
}

export function applyRecipientUnsubscribe(
  html: string,
  text: string,
  url: string,
  preferencesUrl?: string,
): { html: string; text: string } | null {
  const escapedUrl = escapeHtml(url);
  const escapedPrefs = preferencesUrl ? escapeHtml(preferencesUrl) : undefined;

  if (html.includes(IMPORTED_HTML_UNSUBSCRIBE_MARKER)) {
    const doc = parse(html, { scriptingEnabled: false });
    let replaced = 0;
    function walk(node: Tree.Node) {
      if (isElement(node)) {
        if (node.tagName === 'a') {
          const hrefAttr = node.attrs.find((a) => a.name === 'href');
          if (hrefAttr && hrefAttr.value === IMPORTED_HTML_UNSUBSCRIBE_MARKER) {
            hrefAttr.value = url;
            replaced += 1;
            if (preferencesUrl && node.parentNode && 'childNodes' in node.parentNode) {
              const styleAttr = node.attrs.find((a) => a.name === 'style');
              const prefLink = createElement(
                'a',
                [
                  { name: 'href', value: preferencesUrl },
                  ...(styleAttr ? [{ name: 'style', value: styleAttr.value }] : []),
                  { name: 'rel', value: 'noopener noreferrer' },
                ],
                [createText('Manage preferences')],
              );
              const sep = createText(' · ');
              prefLink.parentNode = node.parentNode;
              sep.parentNode = node.parentNode;
              const idx = node.parentNode.childNodes.indexOf(node);
              if (idx >= 0) node.parentNode.childNodes.splice(idx, 0, prefLink, sep);
            }
          }
        }
        for (const child of [...node.childNodes]) walk(child);
      } else if ('childNodes' in node && Array.isArray(node.childNodes)) {
        for (const child of [...node.childNodes]) walk(child);
      }
    }
    walk(doc);
    if (replaced !== 1) return null;
    const finalHtml = serialize(doc);
    if (finalHtml.includes(IMPORTED_HTML_UNSUBSCRIBE_MARKER)) return null;
    const unsubTextLine = `${preferencesUrl ? `Manage preferences: ${preferencesUrl}\n` : ''}Unsubscribe: ${url}`;
    const finalText = text.includes(IMPORTED_HTML_UNSUBSCRIBE_TEXT_MARKER)
      ? text.replaceAll(IMPORTED_HTML_UNSUBSCRIBE_TEXT_MARKER, unsubTextLine)
      : `${text}\n\n${unsubTextLine}`;
    return { html: finalHtml, text: finalText };
  }

  const preferences = escapedPrefs ? `<a href="${escapedPrefs}">Manage preferences</a> · ` : '';
  const footer = `<p style="text-align:center;font:14px Arial,sans-serif">${preferences}<a href="${escapedUrl}">Unsubscribe from this newsletter</a></p>`;
  const legacy =
    '<p style="font-size:12px;color:#69515d">Preview only. Verified sender details and unsubscribe controls are required before delivery.</p></main></body></html>';
  const nextHtml = html.endsWith(legacy)
    ? `${html.slice(0, -legacy.length)}${footer}</main></body></html>`
    : html.replace(/<\/body>\s*<\/html>\s*$/i, `${footer}</body></html>`);
  if (nextHtml === html) return null;
  const nextText =
    text +
    (preferencesUrl ? `\n\nManage preferences: ${preferencesUrl}` : '') +
    `\n\nUnsubscribe from this newsletter: ${url}`;
  return { html: nextHtml, text: nextText };
}
