import { nav } from './console-ui.js';

export const idPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export const inEnvironment = (item, environment) => environment === 'all' || item.environment === environment;

export function consoleHash(value) {
  if (typeof value !== 'string' || !value.startsWith('#/')) return '';
  const parts = value.slice(2).split('/');
  const [page, first, second] = parts;
  if (['sources','alerts'].includes(page) && parts.length === 3 && idPattern.test(first) && idPattern.test(second)) return value;
  if (page === 'databases' && parts.length === 3 && idPattern.test(first) && /^[a-z][a-z0-9-]{0,63}$/.test(second)) return value;
  if (page === 'infrastructure' && parts.length === 2 && idPattern.test(first)) return value;
  if (parts.length === 1 && nav.some(([name]) => name === page)) return value;
  return '';
}

export function workspaceRoute(hash) {
  const [page, first, second] = consoleHash(hash).slice(2).split('/');
  if (page === 'sources') return { workspaceId:first, sourceId:second };
  if (page === 'alerts' && second) return { page, workspaceId:first, incidentId:second };
  if (page === 'databases' && second) return {page,workspaceId:first,managedDatabaseId:second};
  if (page === 'infrastructure' && first) return { page, connectionId:first };
  return { page:page || 'overview' };
}
