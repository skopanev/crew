import {digest, require} from './common.mjs';

export function source(object) {
  const value = Object.fromEntries(['address', 'item_id', 'kind', 'current_revision', 'document', 'annotations',
    'files', 'references'].map(key => [key, object[key] ?? null]));
  value.process = {...object.process};
  if (object.computed && Object.keys(object.computed).length) value.computed = object.computed;
  if (object.remote_links?.length || object.remote_links_revision > 0) {
    value.remote_links = object.remote_links ?? [];
    value.remote_links_revision = object.remote_links_revision ?? 0;
    value.remote_review_required = object.remote_review_required ?? false;
  }
  return value;
}

export const currentPin = (pin, current, contract) => [pin, current, contract].every(Number.isSafeInteger) &&
  1 <= contract && contract <= pin && pin <= current;

export function remoteSatisfied(link) {
  const status = link.status ?? {};
  return currentPin(link.revision, status.current_revision, 1) && status.access === true &&
    status.present === true && status.review_required === false && status.satisfied === true;
}

const lifecycle = new Set(['assignee', 'commit', 'test_bindings', 'returns', 'max_stage']);
export function authoredDocument(document) {
  const result = {...document};
  if (result.data && typeof result.data === 'object' && !Array.isArray(result.data)) {
    result.data = Object.fromEntries(Object.entries(result.data).filter(([key]) => !lifecycle.has(key)));
  }
  return result;
}

export function snapshotSource(object, types, selectedAc = null) {
  const current = source(object);
  for (const key of ['computed', 'item_id', 'remote_review_required']) delete current[key];
  if (current.remote_links?.length) current.remote_links = current.remote_links.map(link =>
    Object.fromEntries(Object.entries(link).filter(([key]) => key !== 'status')));
  for (const key of ['verification', 'pending_run', 'summary', 'status']) delete current.process[key];
  current.files = (current.files ?? []).map(file => file && typeof file === 'object' && !Array.isArray(file)
    ? Object.fromEntries(Object.entries(file).filter(([key]) => key !== 'url')) : file);
  current.document = authoredDocument(current.document);
  const role = types[object.kind].role, selected = new Set(typeof selectedAc === 'string' ? [selectedAc] : selectedAc ?? []);
  if (['task', 'ac', 'requirement', 'group'].includes(role)) {
    delete current.current_revision;
    delete current.contract_revision;
    current.document = Object.fromEntries(Object.entries(current.document).filter(([key]) =>
      ['data', 'parent', 'links', 'present', 'schema_revision'].includes(key)));
  }
  if (role === 'task' || role === 'ac' && selectedAc !== null && !selected.has(object.address)) delete current.process;
  if (role === 'task') {
    current.annotations = {...current.annotations};
    const comments = current.annotations.comments;
    if (comments && typeof comments === 'object' && !Array.isArray(comments)) {
      current.annotations.comments = Object.fromEntries(Object.entries(comments).filter(([, comment]) => comment.actor_type !== 'agent'));
    }
    for (const key of ['comments', 'description', 'attachments']) {
      const value = current.annotations[key];
      if (!value || typeof value === 'object' && !Object.keys(value).length) delete current.annotations[key];
    }
  }
  return current;
}

export const authoredMeaning = meaning => Object.fromEntries(Object.entries(meaning).filter(([key]) => !['number', 'reason'].includes(key)));
export const selectedCriteria = assignment => assignment.joppa.criteria ?? [assignment.ac];
export const unchanged = (old, current) => require(digest(old) === digest(current),
  'Joppa context changed during planning; read the criterion again');
