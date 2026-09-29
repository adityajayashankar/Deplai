import { conversationError, isConversationId } from './conversation-http';
import AdmZip from 'adm-zip';
import { LEGACY_REVISION, RevisionNotInExecution, type ExecutionRevisionView, type RevisionArchive, type RevisionFileContent } from './revision-view';

/**
 * Request handling for the read-only build source routes, kept free of Next.js and session
 * code so ownership and input rules are testable against a real conversation service.
 */

const REVISION = /^[0-9a-f]{64}$/;
/** Entries carry a fixed time so one revision always downloads as the same bytes. */
const ARCHIVE_TIME = new Date(2020, 0, 1, 0, 0, 0);
const SAFE_PATH = /^(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/;

type RevisionReader = {
  executionRevision(userId: string, conversationId: string, executionId: string, revisionId?: string | null): Promise<ExecutionRevisionView>;
  executionFile(userId: string, conversationId: string, executionId: string, revisionId: string, path: string): Promise<RevisionFileContent | null>;
  executionBaselineFile(userId: string, conversationId: string, executionId: string, revisionId: string, path: string): Promise<RevisionFileContent | null>;
};

type ArchiveReader = {
  executionArchive(userId: string, conversationId: string, executionId: string, revisionId: string | null): Promise<RevisionArchive | null>;
};

export type ArchiveHttpResult = RevisionHttpResult | { status: 200; zip: Buffer; filename: string };

export type RevisionHttpResult = { status: number; body: Record<string, unknown> };

const notFound = (error: string): RevisionHttpResult => ({ status: 404, body: { error } });

function failure(error: unknown, fallback: string): RevisionHttpResult {
  if (error instanceof RevisionNotInExecution) return notFound(error.message);
  const body = conversationError(error, fallback);
  return { status: body.status, body: { error: body.error } };
}

export async function readExecutionRevision(service: RevisionReader, userId: string | null, id: string, executionId: string, revision: string | null): Promise<RevisionHttpResult> {
  if (!userId) return { status: 401, body: { error: 'Authentication required' } };
  if (!isConversationId(id) || !isConversationId(executionId)) return notFound('Build not found');
  if (revision !== null && !REVISION.test(revision)) return notFound('Revision not found');
  try {
    return { status: 200, body: { revision: await service.executionRevision(userId, id.toLowerCase(), executionId.toLowerCase(), revision) } };
  } catch (error) {
    return failure(error, 'Unable to load this build\'s source.');
  }
}

/** `baseline` reads the same path from the revision the selected one is compared against (for the diff view). */
export async function readExecutionFile(service: RevisionReader, userId: string | null, id: string, executionId: string, revision: string, filePath: string, baseline = false): Promise<RevisionHttpResult> {
  if (!userId) return { status: 401, body: { error: 'Authentication required' } };
  if (!isConversationId(id) || !isConversationId(executionId)) return notFound('Build not found');
  if (!(REVISION.test(revision) || (revision === LEGACY_REVISION && !baseline))) return notFound('Revision not found');
  if (filePath.length > 512 || !SAFE_PATH.test(filePath) || filePath.split('/').some((part) => part === '.' || part === '..')) return notFound('File not found');
  try {
    const read = baseline ? service.executionBaselineFile.bind(service) : service.executionFile.bind(service);
    const file = await read(userId, id.toLowerCase(), executionId.toLowerCase(), revision, filePath);
    return file ? { status: 200, body: { file } } : notFound('File not found');
  } catch (error) {
    return failure(error, 'Unable to load this file.');
  }
}

/** Zip of one stored revision (the head when `revision` is null), rooted in a folder named after the build. */
export async function readExecutionArchive(service: ArchiveReader, userId: string | null, id: string, executionId: string, revision: string | null): Promise<ArchiveHttpResult> {
  if (!userId) return { status: 401, body: { error: 'Authentication required' } };
  if (!isConversationId(id) || !isConversationId(executionId)) return notFound('Build not found');
  if (revision !== null && !REVISION.test(revision)) return notFound('Revision not found');
  try {
    const archive = await service.executionArchive(userId, id.toLowerCase(), executionId.toLowerCase(), revision);
    if (!archive || !archive.files.length) return notFound('This build has no stored source to download.');
    const folder = `deplai-${executionId.toLowerCase().slice(0, 8)}-${archive.revisionId.slice(0, 12)}`;
    const zip = new AdmZip();
    for (const file of archive.files) {
      const name = `${folder}/${file.path}`;
      zip.addFile(name, file.bytes);
      const entry = zip.getEntry(name);
      if (entry) entry.header.time = ARCHIVE_TIME;
    }
    return { status: 200, zip: zip.toBuffer(), filename: `${folder}.zip` };
  } catch (error) {
    return failure(error, 'Unable to prepare the download.');
  }
}
