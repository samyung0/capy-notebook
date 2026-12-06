import type { SourceFile } from '@/api/types';
import longXlsxSHA from '../../bench/editor/fixtures/office/large-gradebook.xlsx?sha256';
import longXlsxURL from '../../bench/editor/fixtures/office/large-gradebook.xlsx?url';
import longDocxSHA from '../../bench/editor/fixtures/office/long-handbook.docx?sha256';
import longDocxURL from '../../bench/editor/fixtures/office/long-handbook.docx?url';
import rowsXlsxSHA from '../../bench/editor/fixtures/office/rows-50k.xlsx?sha256';
import rowsXlsxURL from '../../bench/editor/fixtures/office/rows-50k.xlsx?url';
import longPptxSHA from '../../bench/parsers/fixtures/docs/jp_llm2.pptx?sha256';
import longPptxURL from '../../bench/parsers/fixtures/docs/jp_llm2.pptx?url';
import xlsxSHA from '../../e2e/fixtures/files/rich-content/course-guide.xlsx?sha256';
import xlsxURL from '../../e2e/fixtures/files/rich-content/course-guide.xlsx?url';
import docxSHA from '../../e2e/fixtures/files/rich-content/exchange-plan.docx?sha256';
import docxURL from '../../e2e/fixtures/files/rich-content/exchange-plan.docx?url';
import pptxSHA from '../../e2e/fixtures/files/rich-content/lecture.pptx?sha256';
import pptxURL from '../../e2e/fixtures/files/rich-content/lecture.pptx?url';
import longDocxStateURL from './fixtures/long-docx-checkpoint.bin?url';
import longPptxStateURL from './fixtures/long-pptx-checkpoint.bin?url';
import longXlsxStateURL from './fixtures/long-xlsx-checkpoint.bin?url';
import docxStateURL from './fixtures/rich-docx-checkpoint.bin?url';
import pptxStateURL from './fixtures/rich-pptx-checkpoint.bin?url';
import xlsxStateURL from './fixtures/rich-xlsx-checkpoint.bin?url';
import rowsXlsxStateURL from './fixtures/rows-xlsx-checkpoint.bin?url';

/** The Office perf spec's ~250-page DOCX and its room state, which its web
 * server generates before building (bench/editor/scripts/office-server.mjs);
 * empty in a build made without them. */
const generatedDocx = import.meta.glob<string>(
  '/bench/editor/.results/office-fixtures/long-handbook-250*',
  { eager: true, import: 'default', query: '?url' }
);
const longDocx250URL =
  generatedDocx[
    '/bench/editor/.results/office-fixtures/long-handbook-250.docx'
  ];
const longDocx250StateURL =
  generatedDocx[
    '/bench/editor/.results/office-fixtures/long-handbook-250-checkpoint.bin'
  ];
const longDocx250SHA = Object.values(
  import.meta.glob<string | undefined>(
    '/bench/editor/.results/office-fixtures/long-handbook-250.docx',
    { eager: true, import: 'default', query: '?sha256' }
  )
)[0];

export const biologyOfficeFixtures = [
  {
    format: 'docx',
    id: 'bio-office-docx',
    kind: 'doc',
    name: 'exchange-plan.docx',
    sizeBytes: 65_718,
    sourceSHA256: docxSHA,
    sourceURL: docxURL,
    stateURL: docxStateURL,
  },
  {
    format: 'xlsx',
    id: 'bio-office-xlsx',
    kind: 'sheet',
    name: 'course-guide.xlsx',
    sizeBytes: 145_425,
    sourceSHA256: xlsxSHA,
    sourceURL: xlsxURL,
    stateURL: xlsxStateURL,
  },
  {
    format: 'pptx',
    id: 'bio-office-pptx',
    kind: 'slides',
    name: 'lecture.pptx',
    sizeBytes: 311_193,
    sourceSHA256: pptxSHA,
    sourceURL: pptxURL,
    stateURL: pptxStateURL,
  },
  // The large files of the Office perf spec (bench/editor), seeded by
  // VITE_LOAD_TEST_SEED like the editor perf notes.
  ...(import.meta.env.VITE_LOAD_TEST_SEED === 'true'
    ? ([
        {
          format: 'docx',
          id: 'bio-office-docx-long',
          kind: 'doc',
          name: 'long-handbook.docx',
          sizeBytes: 41_117,
          sourceSHA256: longDocxSHA,
          sourceURL: longDocxURL,
          stateURL: longDocxStateURL,
        },
        ...(longDocx250URL && longDocx250StateURL
          ? [
              {
                format: 'docx',
                id: 'bio-office-docx-250',
                kind: 'doc',
                name: 'long-handbook-250.docx',
                // The generating Python's zlib sets the exact size: 74,310
                // bytes with zlib-ng (3.14 on Windows), 74,928 with zlib 1.3.1.
                sizeBytes: 74_310,
                sourceSHA256: longDocx250SHA,
                sourceURL: longDocx250URL,
                stateURL: longDocx250StateURL,
              } as const,
            ]
          : []),
        {
          format: 'xlsx',
          id: 'bio-office-xlsx-long',
          kind: 'sheet',
          name: 'large-gradebook.xlsx',
          sizeBytes: 1_362_647,
          sourceSHA256: longXlsxSHA,
          sourceURL: longXlsxURL,
          stateURL: longXlsxStateURL,
        },
        // One sheet of 50,000 rows, scrolled by the spec.
        {
          format: 'xlsx',
          id: 'bio-office-xlsx-rows',
          kind: 'sheet',
          name: 'rows-50k.xlsx',
          sizeBytes: 3_282_402,
          sourceSHA256: rowsXlsxSHA,
          sourceURL: rowsXlsxURL,
          stateURL: rowsXlsxStateURL,
        },
        {
          format: 'pptx',
          id: 'bio-office-pptx-long',
          kind: 'slides',
          name: 'jp_llm2.pptx',
          sizeBytes: 24_390_706,
          sourceSHA256: longPptxSHA,
          sourceURL: longPptxURL,
          stateURL: longPptxStateURL,
        },
      ] as const)
    : []),
] as const;

/** A standalone DOCX (no workspace) over the exchange plan's bytes, so the
 * Files page shows an Office file that opens read-only outside a workspace. */
export const standaloneOfficeFixtures = [
  {
    ...biologyOfficeFixtures[0],
    id: 'standalone-office-docx',
    name: 'Internship application.docx',
  },
] as const;

/** The mock worker's legacy Office conversion, as the server completes one
 * (`CompleteLegacyConvert`): the file takes its new format's name and a
 * revision. A fixture stands in for the converted bytes; its link is
 * returned. */
export function convertMockLegacyFile(
  file: Pick<SourceFile, 'name' | 'revision' | 'sizeBytes'>,
  convertTo: 'docx' | 'xlsx' | 'pptx'
): string {
  const fixture = biologyOfficeFixtures.find(
    ({ format }) => format === convertTo
  );
  if (!fixture) throw new Error(`No ${convertTo} fixture`);
  file.name = file.name.replace(/[^.]+$/, convertTo);
  file.revision += 1;
  file.sizeBytes = fixture.sizeBytes;
  return fixture.sourceURL;
}

/** The worker's one ingest event after that swap (`_publish_converted` in
 * pipeline/ingest/worker.py): waiting for the parse the gateway queued, or
 * with parsing off stored as it is. */
export function mockConvertedEvent(name: string, parseMode: string) {
  return parseMode === 'none'
    ? {
        indexed: false,
        message: `${name}: stored without parsing (not indexed for retrieval).`,
        pct: 100,
        stage: 'done',
        status: 'ready' as const,
      }
    : { message: '', pct: 5, stage: 'queued', status: 'pending' as const };
}
