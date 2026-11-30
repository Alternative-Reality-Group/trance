import { Catalog, MessageProcessor } from '@a2ui/web_core/v0_9';
import {
  AudioPlayerApi, BasicCatalogThemeSchema, ButtonApi, CardApi, CheckBoxApi, ChoicePickerApi, ColumnApi, DateTimeInputApi,
  DividerApi, IconApi, ImageApi, ListApi, ModalApi, RowApi, SliderApi, TabsApi, TextApi, TextFieldApi, V09_SPEC_FUNCTIONS,
  VideoApi,
} from '@a2ui/web_core/v0_9/basic_catalog';
import type { EventInput } from './events';
import { type DB, now } from './store';
import { jsonClone } from './util';

/**
 * One A2UI component: `{ id, component, ...properties }`. A component may also
 * carry `style`, which is this runtime's own addition: A2UI never sees it.
 */
export type Component = { id: string; component: string } & Record<string, unknown>;

/** Visual properties of a panel or a component, e.g. `{ background: "#1f8a4c", color: "white" }`. */
export type Style = Record<string, string>;

export interface Surface {
  id: string;
  title: string;
  components: Component[];
  data: Record<string, unknown>;
  /** Style of the panel as a whole. */
  style: Style;
}

/** What `Surfaces.show` takes: a new surface, or a patch to an existing one. */
export interface SurfacePatch {
  surfaceId: string;
  title?: string;
  components?: Component[];
  remove?: string[];
  data?: Record<string, unknown>;
  style?: Record<string, unknown>;
}

/** The operations on surfaces that can be handed to code outside the kernel. */
export interface SurfaceAccess {
  list(): Surface[];
  get(id: string): Surface | undefined;
  show(input: SurfacePatch): Surface;
  setData(surfaceId: string, path: string, value: unknown): void;
  remove(surfaceId: string): void;
}

export class SurfaceError extends Error {}

const VERSION = 'v0.9' as const;
const CATALOG_ID = 'https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json';

/**
 * A2UI's basic catalog, built from its plain component definitions rather than
 * from `basicCatalog`, whose components are web components and need a DOM.
 * The runtime only validates surfaces; drawing them is the interface's job.
 * This keeps the core loadable where there is no DOM: workers, servers, phones.
 */
const basicCatalog = new Catalog(
  CATALOG_ID,
  '0.9',
  [TextApi, ImageApi, IconApi, VideoApi, AudioPlayerApi, RowApi, ColumnApi, ListApi, CardApi, TabsApi, ModalApi, DividerApi,
    ButtonApi, TextFieldApi, CheckBoxApi, ChoicePickerApi, SliderApi, DateTimeInputApi] as any,
  V09_SPEC_FUNCTIONS as any,
  { themeSchema: BasicCatalogThemeSchema } as any,
);
const KNOWN = new Set<string>(basicCatalog.components.keys());

/** The style properties a panel or component may set. Anything else is refused. */
export const STYLE_KEYS = [
  'background', 'color', 'borderColor', 'borderWidth', 'borderStyle', 'borderRadius', 'padding', 'margin', 'gap',
  'fontSize', 'fontWeight', 'fontStyle', 'textAlign', 'textDecoration', 'width', 'minHeight', 'opacity',
] as const;
// Colours, lengths, keywords and gradients. No quotes, semicolons or braces, so a value cannot carry more CSS.
const STYLE_VALUE = /^[#%.,()/\sa-zA-Z0-9+-]{1,120}$/;

function checkStyle(raw: unknown, where: string): Style {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new SurfaceError(`${where}: "style" must be an object`);
  const out: Style = {};
  for (const [key, v] of Object.entries(raw)) {
    if (!(STYLE_KEYS as readonly string[]).includes(key)) {
      throw new SurfaceError(`${where}: "${key}" is not a style property; use one of ${STYLE_KEYS.join(', ')}`);
    }
    const value = String(v).trim();
    if (!STYLE_VALUE.test(value) || /url\s*\(|expression|javascript/i.test(value)) {
      throw new SurfaceError(`${where}: "${value.slice(0, 40)}" is not an allowed value for ${key}`);
    }
    out[key] = value;
  }
  return out;
}

const withoutStyle = (c: Component): Component => {
  if (!('style' in c)) return c;
  const { style: _style, ...rest } = c;
  return rest as Component;
};

/** The A2UI messages that reproduce a surface from nothing. */
export function surfaceMessages(s: Surface): unknown[] {
  return [
    { version: VERSION, createSurface: { surfaceId: s.id, catalogId: CATALOG_ID } },
    { version: VERSION, updateComponents: { surfaceId: s.id, components: s.components.map(withoutStyle) } },
    { version: VERSION, updateDataModel: { surfaceId: s.id, path: '/', value: s.data } },
  ];
}

/** How a surface is styled: the panel as a whole, and each component that has a style, by id. */
export function surfaceStyles(s: Surface): { panel: Style; components: Record<string, Style> } {
  const components: Record<string, Style> = {};
  for (const c of s.components) {
    if (c.style && typeof c.style === 'object' && Object.keys(c.style).length) components[c.id] = c.style as Style;
  }
  return { panel: s.style, components };
}

/** Where surfaces are kept. */
interface Backend {
  get(id: string): Surface | undefined;
  ids(): string[];
  put(s: Surface): void;
  delete(id: string): void;
}

function dbBackend(db: DB): Backend {
  return {
    get(id) {
      const r = db.prepare(`SELECT * FROM surfaces WHERE id = ?`).get(id) as any;
      return (
        r && {
          id: r.id,
          title: r.title,
          components: JSON.parse(r.components),
          data: JSON.parse(r.data),
          style: JSON.parse(r.style ?? '{}'),
        }
      );
    },
    ids: () => (db.prepare(`SELECT id FROM surfaces ORDER BY created_at`).all() as any[]).map((r) => r.id),
    put(s) {
      const t = now();
      db.prepare(
        `INSERT INTO surfaces (id, title, components, data, style, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET title = excluded.title, components = excluded.components,
           data = excluded.data, style = excluded.style, updated_at = excluded.updated_at`,
      ).run(s.id, s.title, JSON.stringify(s.components), JSON.stringify(s.data), JSON.stringify(s.style), t, t);
    },
    delete: (id) => void db.prepare(`DELETE FROM surfaces WHERE id = ?`).run(id),
  };
}

/** Starts as a copy of `under`; changes are held in memory and never reach it. */
function overlay(under: Backend): Backend {
  const changed = new Map<string, Surface | null>();
  return {
    get: (id) => (changed.has(id) ? (changed.get(id) ?? undefined) : under.get(id)),
    ids: () => [...new Set([...under.ids(), ...changed.keys()])].filter((id) => changed.get(id) !== null),
    put: (s) => void changed.set(s.id, jsonClone(s)),
    delete: (id) => void changed.set(id, null),
  };
}

function setAtPath(root: Record<string, unknown>, path: string, value: unknown): Record<string, unknown> {
  const keys = path.split('/').filter(Boolean);
  if (keys.length === 0) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new SurfaceError('the root of a surface’s data must be an object');
    }
    return value as Record<string, unknown>;
  }
  const copy = jsonClone(root);
  let cur: any = copy;
  for (const k of keys.slice(0, -1)) {
    if (typeof cur[k] !== 'object' || cur[k] === null) cur[k] = {};
    cur = cur[k];
  }
  cur[keys.at(-1)!] = value;
  return copy;
}

function collectActions(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) v.forEach((x) => collectActions(x, out));
  else if (typeof v === 'object' && v !== null) {
    const o = v as Record<string, any>;
    if (o.event && typeof o.event === 'object' && typeof o.event.name === 'string') out.push(o.event.name);
    Object.values(o).forEach((x) => collectActions(x, out));
  }
  return out;
}

/**
 * Surfaces are the environment's persistent interfaces. Each is an A2UI
 * component tree plus a data model, stored in the database and changed by
 * patches. The renderer only draws them; it holds no state of its own.
 */
export class Surfaces implements SurfaceAccess {
  private backend: Backend;

  constructor(
    db: DB | Backend,
    private log: { append(e: EventInput): unknown },
    /** Whether a name used as a button action is something the runtime can run. */
    private isAction: (name: string) => boolean = () => true,
  ) {
    this.backend = 'prepare' in db ? dbBackend(db) : db;
  }

  /**
   * A private copy to try changes on: it starts with the same surfaces and
   * validates the same way, but nothing done to it is stored, shown or logged.
   */
  scratch(): Surfaces {
    return new Surfaces(overlay(this.backend), { append: () => undefined }, this.isAction);
  }

  get(id: string): Surface | undefined {
    return this.backend.get(id);
  }

  list(): Surface[] {
    return this.backend.ids().map((id) => this.backend.get(id)!);
  }

  /**
   * Create a surface or patch an existing one. Components are merged by id, so
   * a change sends only the components that differ. Nothing is saved unless
   * the result is a valid interface.
   */
  show(input: SurfacePatch): Surface {
    if (typeof input?.surfaceId !== 'string') throw new SurfaceError('"surfaceId" is missing');
    const existing = this.get(input.surfaceId);
    const byId = new Map((existing?.components ?? []).map((c) => [c.id, c]));
    for (const id of input.remove ?? []) byId.delete(id);
    for (const c of input.components ?? []) {
      if (typeof c?.id !== 'string') throw new SurfaceError('every component needs an "id"');
      byId.set(c.id, 'style' in c ? { ...c, style: checkStyle(c.style, `component "${c.id}"`) } : c);
    }
    const next: Surface = {
      id: input.surfaceId,
      title: input.title ?? existing?.title ?? input.surfaceId,
      components: [...byId.values()],
      data: input.data ? { ...(existing?.data ?? {}), ...input.data } : (existing?.data ?? {}),
      style: input.style !== undefined ? checkStyle(input.style, 'the surface') : (existing?.style ?? {}),
    };
    this.validate(next);
    this.backend.put(next);

    const messages: unknown[] = [];
    if (!existing) messages.push(...surfaceMessages(next));
    else {
      // A2UI has no "remove component" message, so a removal recreates the surface.
      if (input.remove?.length) {
        messages.push({ version: VERSION, deleteSurface: { surfaceId: next.id } }, ...surfaceMessages(next));
      } else {
        if (input.components?.length) {
          messages.push({
            version: VERSION,
            updateComponents: { surfaceId: next.id, components: input.components.map(withoutStyle) },
          });
        }
        if (input.data) {
          messages.push({ version: VERSION, updateDataModel: { surfaceId: next.id, path: '/', value: next.data } });
        }
      }
    }
    this.log.append({
      type: existing ? 'surface.updated' : 'surface.created',
      data: { surfaceId: next.id, title: next.title, messages, styles: surfaceStyles(next) },
    });
    return next;
  }

  /** Change one value in a surface's data. Everything bound to it redraws. */
  setData(surfaceId: string, path: string, value: unknown): void {
    const s = this.get(surfaceId);
    if (!s) throw new SurfaceError(`there is no surface "${surfaceId}"`);
    if (typeof path !== 'string') throw new SurfaceError('"path" must be a string such as "/count"');
    s.data = setAtPath(s.data, path, value);
    this.backend.put(s);
    this.log.append({
      type: 'surface.updated',
      data: {
        surfaceId,
        title: s.title,
        messages: [{ version: VERSION, updateDataModel: { surfaceId, path: path || '/', value } }],
      },
    });
  }

  /**
   * Record what the user typed or toggled in a surface's own controls. The
   * interface already shows it, so nothing is sent back; it is stored so the
   * surface comes back as the user left it.
   */
  saveUserData(surfaceId: string, data: Record<string, unknown>): void {
    const s = this.get(surfaceId);
    if (!s) return;
    s.data = data;
    this.backend.put(s);
    this.log.append({ type: 'surface.edited', actor: 'user', data: { surfaceId } });
  }

  remove(surfaceId: string): void {
    if (!this.get(surfaceId)) throw new SurfaceError(`there is no surface "${surfaceId}"`);
    this.backend.delete(surfaceId);
    this.log.append({
      type: 'surface.removed',
      data: { surfaceId, messages: [{ version: VERSION, deleteSurface: { surfaceId } }] },
    });
  }

  private validate(s: Surface): void {
    if (!/^[a-z][a-z0-9_-]*$/.test(s.id)) throw new SurfaceError(`invalid surface id "${s.id}"`);
    const ids = new Set(s.components.map((c) => c.id));
    if (!ids.has('root')) throw new SurfaceError('a surface needs a component with id "root"');
    for (const c of s.components) {
      if (!KNOWN.has(c.component)) {
        throw new SurfaceError(`"${c.component}" is not a component; use one of ${[...KNOWN].join(', ')}`);
      }
      for (const key of ['child', 'trigger', 'content'] as const) {
        const ref = c[key];
        if (typeof ref === 'string' && !ids.has(ref)) {
          throw new SurfaceError(`component "${c.id}" refers to "${ref}", which does not exist`);
        }
      }
      for (const tab of Array.isArray(c.tabs) ? (c.tabs as Array<{ child?: unknown }>) : []) {
        if (typeof tab?.child === 'string' && !ids.has(tab.child)) {
          throw new SurfaceError(`component "${c.id}" refers to "${tab.child}", which does not exist`);
        }
      }
      if (Array.isArray(c.children)) {
        for (const ref of c.children) {
          if (typeof ref === 'string' && !ids.has(ref)) {
            throw new SurfaceError(`component "${c.id}" refers to "${ref}", which does not exist`);
          }
        }
      }
    }
    for (const name of collectActions(s.components)) {
      if (!this.isAction(name)) {
        throw new SurfaceError(`action "${name}" is not a capability; an action’s name must be a capability name`);
      }
    }
    // The reference implementation has the final say on component properties.
    const errors = new MessageProcessor([basicCatalog]).processMessagesWithErrors(surfaceMessages(s));
    if (errors.length) {
      throw new SurfaceError(errors.map((e: any) => e.error?.message ?? JSON.stringify(e)).join('; '));
    }
  }
}
