import type { ExtraProps } from 'react-markdown';

// react-markdown supplies the syntax node to custom renderers. It is not an
// HTML attribute and would otherwise serialize to "[object Object]".
export function markdownDomProps<T extends object>(props: T): T {
  const attributes: T & ExtraProps = { ...props };
  delete attributes.node;
  return attributes;
}
