import type { WorkspaceSummary } from '@/api/types';
import { PublicNav } from '@/components/app/PublicHeader';
import { Button } from '@/components/ui/Button';
import { CoverFill } from '@/components/ui/CoverArt';
import { Icon } from '@/components/ui/Icon';
import { m } from '@/i18n';
import { coverPaint, defaultCover, shownCover } from '@/lib/coverArt';
import { fileIconName, materialIconName } from '@/lib/fileIcons';
import { workspaceIconUrl } from '@/lib/icon-catalog';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function FileIcon({ name }: { name: string }) {
  return (
    <svg aria-hidden="true" strokeWidth="1.3" viewBox="0 0 16 16">
      <use data-file-icon={name} />
    </svg>
  );
}

type PracticeItems = WorkspaceSummary['materials'];

function PracticeSection({
  items,
  openURL,
  title,
}: {
  items: PracticeItems;
  openURL: string;
  title: string;
}) {
  if (!items.length) return null;
  const rows = items.map((item) => (
    <li key={item.title}>
      <a href={openURL} title={m.summary_sign_in_hint()}>
        <FileIcon name={materialIconName(item.kind)} />
        {item.title}
      </a>
    </li>
  ));
  return (
    <section>
      <h2>
        {title} <span>{items.length}</span>
      </h2>
      <ul>{rows.slice(0, 3)}</ul>
      {rows.length > 3 && (
        <details className="summary-more">
          <summary>
            <span>{m.bank_show_all()}</span>
            <span>{m.bank_show_less()}</span>
            <Icon name="chevronDown" size={16} />
          </summary>
          <ul>{rows.slice(3)}</ul>
        </details>
      )}
    </section>
  );
}

const dateFormat = new Intl.DateTimeFormat('en', {
  dateStyle: 'medium',
  timeZone: 'UTC',
});

function FileRow({
  file,
  token,
}: {
  file: WorkspaceSummary['files'][number];
  token: string;
}) {
  return (
    <li>
      <a href={`/open/${token}`} title={m.summary_sign_in_hint()}>
        <span className="summary-thumb">
          <FileIcon
            name={
              file.materialKind
                ? materialIconName(file.materialKind)
                : fileIconName({ kind: 'unknown', name: file.name })
            }
          />
          {file.thumbnail && (
            <img
              alt=""
              decoding="async"
              height="32"
              loading="lazy"
              src={`/p/workspaces/${token}/thumbnails/${file.thumbnail}`}
              width="44"
            />
          )}
        </span>
        <span>{file.name}</span>
        <small>{formatBytes(file.sizeBytes)}</small>
        <time dateTime={file.addedAt}>
          {dateFormat.format(new Date(file.addedAt))}
        </time>
      </a>
    </li>
  );
}

function FileTree({
  topics,
  files,
  count,
  token,
}: Pick<WorkspaceSummary, 'topics' | 'files'> & {
  count: number;
  token: string;
}) {
  const groups = files.length
    ? [...topics, { files, name: m.topic_other_files() }]
    : topics;
  const firstGroup = groups.find((group) => group.files.length);
  return (
    <section>
      <div className="summary-files-heading">
        <h2>
          {m.nav_files()} <span>{count}</span>
        </h2>
        {groups.filter((group) => group.files.length).length > 1 && (
          <button
            aria-controls="summary-tree"
            className="summary-toggle"
            hidden
            type="button"
          >
            <span>
              <Icon name="folderExpand" size={16} />
              {m.workspace_expand_topics()}
            </span>
            <span>
              <Icon name="folderCollapse" size={16} />
              {m.workspace_collapse_topics()}
            </span>
          </button>
        )}
      </div>
      <div id="summary-tree">
        {groups.map((group) =>
          group.files.length ? (
            <details
              className="summary-topic"
              key={group.name}
              open={group === firstGroup}
            >
              <summary>
                <Icon name="chevronDown" size={16} />
                {group.name}
                <small>{group.files.length}</small>
              </summary>
              <ul>
                {group.files.map((file) => (
                  <FileRow file={file} key={file.name} token={token} />
                ))}
              </ul>
            </details>
          ) : (
            <div className="summary-vacant" key={group.name}>
              {group.name}
              <small>0</small>
            </div>
          )
        )}
      </div>
    </section>
  );
}

/** Static markup only. Native disclosure keeps the outline usable before JS. */
export function WorkspacePreview({
  id,
  summary,
  openURL,
  fileCount,
  token,
}: {
  id: string;
  summary: WorkspaceSummary;
  openURL: string;
  fileCount: number;
  token: string;
}) {
  const {
    author,
    authorAvatarUrl,
    description,
    materials,
    name,
    tags,
    files,
    topics,
  } = summary;
  const paint = coverPaint(
    id,
    name,
    shownCover(summary.cover) ?? defaultCover(id)
  );
  return (
    <div className="workspace-preview" data-workspace-id={id}>
      <header className="summary-header">
        <a className="summary-brand" href="/">
          Capy Notebook
        </a>
        <PublicNav />
      </header>
      <main>
        <div className="summary-cover">
          <CoverFill paint={paint} />
        </div>
        <div className="summary-meta">
          <img
            alt=""
            className="summary-icon"
            height="72"
            src={workspaceIconUrl(summary)}
            width="72"
          />
          <div className="summary-intro">
            <h1>{name}</h1>
            <div className="summary-info">
              {author && (
                <p className="summary-byline">
                  {authorAvatarUrl && (
                    <img
                      alt=""
                      className="summary-avatar"
                      height="24"
                      src={authorAvatarUrl}
                      width="24"
                    />
                  )}
                  {author}
                </p>
              )}
              {tags.length > 0 && (
                <ul className="summary-tags">
                  {tags.map((tag) => (
                    <li key={tag}># {tag}</li>
                  ))}
                </ul>
              )}
            </div>
            {description && (
              <p className="summary-description">{description}</p>
            )}
          </div>
          <div className="summary-action">
            <Button asChild iconRight="navigationForward" size="lg">
              <a href={openURL}>{m.summary_open()}</a>
            </Button>
          </div>
        </div>
        <div className="summary-contents">
          {(topics.length > 0 || fileCount > 0) && (
            <FileTree
              count={fileCount}
              files={files}
              token={token}
              topics={topics}
            />
          )}
          {materials.length > 0 && (
            <div className="summary-practice">
              <PracticeSection
                items={materials.filter((item) => item.kind === 'quiz')}
                openURL={openURL}
                title={m.nav_quizzes()}
              />
              <PracticeSection
                items={materials.filter((item) => item.kind === 'flashcards')}
                openURL={openURL}
                title={m.editor_flashcards()}
              />
            </div>
          )}
          {!topics.length && !fileCount && !materials.length && (
            <p>{m.summary_empty()}</p>
          )}
        </div>
      </main>
    </div>
  );
}
