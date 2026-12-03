import { readFileSync } from 'node:fs';

/** Go's sourceupload.FilesEditable (Q853 A), read from the agent-tool
 * contract Go generates from it: edit_office_document is offered only while
 * files are editable (Q854 A). The mocks mirror it as src/mocks/db.ts
 * FILES_EDITABLE. */
export const FILES_EDITABLE = (
  JSON.parse(
    readFileSync(
      new URL(
        '../../pipeline/pipeline/generated/agent_tools.json',
        import.meta.url
      ),
      'utf8'
    )
  ) as { tools: { name: string }[] }
).tools.some((tool) => tool.name === 'edit_office_document');
