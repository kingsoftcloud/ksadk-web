/** Only a successful root with an explicit list can confirm a subgraph reply. */
export function langGraphOutputRefs(refs: unknown): ReadonlySet<string> | undefined {
  if (!Array.isArray(refs)) return;
  const keys = new Set<string>();
  for (const ref of refs) {
    const scope = ref?.scope_id ?? ref?.scopeId;
    const item = ref?.item_id ?? ref?.itemId;
    if (typeof scope !== 'string' || !scope || typeof item !== 'string' || !item) return;
    keys.add(JSON.stringify([scope, item]));
  }
  return keys;
}

export function selectedLangGraphText(
  refs: ReadonlySet<string>, scope: unknown, item: unknown, child: boolean, failed: boolean,
): boolean {
  // Other root messages can carry narrative around tool calls. Preserve their
  // distinct identities even when the final answer points at the last one.
  return !failed && (!child || refs.has(JSON.stringify([scope, item])));
}
