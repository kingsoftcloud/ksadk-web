import manifest from './assets/manifest.json';

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function componentList(raw: unknown): Record<string, unknown>[] {
  const entries: Record<string, unknown>[] = [];
  let overflow = false;
  function append(rawComponent: unknown, depth = 0): string {
    if (depth > 64 || entries.length >= 2048) {
      overflow = true;
      return '';
    }
    if (typeof rawComponent === 'string') return rawComponent;
    const node = object(rawComponent);
    const id = String(node.id || node.component_id || '');
    const component = String(node.component || node.type || '');
    if (!id || !component) return '';
    const { children: nested, props: attributes, ...flat } = node;
    const props = attributes === undefined ? flat : object(attributes);
    const children = Array.isArray(nested) ? nested.map(child => append(child, depth + 1)).filter(Boolean) : [];
    entries.push({ id, component, ...props, ...(children.length && !props.children && !props.child ? { children } : {}) });
    return id;
  }
  if (Array.isArray(raw)) raw.forEach(value => append(value));
  // Send one invalid component to the existing validation UI instead of a partial form.
  return overflow ? [{}] : entries;
}

// Both the legacy Responses stream and persisted session events carry these snapshots.
export function surfaceOperations(phase: 'begin' | 'update' | 'end', surfaceId: string, source: unknown) {
  if (phase === 'end') return [{ version: 'v0.9', deleteSurface: { surfaceId } }];
  const payload = object(source);
  const surface = payload.surface ? object(payload.surface) : payload;
  const explicit = payload.operations ?? payload.a2ui_operations ?? payload.a2uiOperations;
  if (Array.isArray(explicit)) return explicit as Record<string, unknown>[];
  const components = componentList(surface.components);
  const data = surface.data_model ?? surface.dataModel;
  return [
    ...(phase === 'begin' ? [{ version: 'v0.9', createSurface: { surfaceId,
      catalogId: surface.catalog_id || surface.catalogId || manifest.catalog_id } }] : []),
    ...(components.length ? [{ version: 'v0.9', updateComponents: { surfaceId, components } }] : []),
    ...(data === undefined ? [] : [{ version: 'v0.9', updateDataModel: { surfaceId, path: '/', value: data } }]),
  ];
}
