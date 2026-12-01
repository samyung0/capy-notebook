import { randomUUID } from 'node:crypto';
import {
  type APIRequestContext,
  type Browser,
  test as base,
  type Page,
} from '@playwright/test';
import type { Material, Workspace } from '../../src/api/types';
import { e2eHeaders, seed, users } from './seed';

type MaterialFactory = {
  createNote: (input: {
    blockId: string;
    body: string;
    title: string;
    workspaceId: string;
  }) => Promise<Material>;
};

type WorkspaceFactory = {
  create: (input: {
    kind?: 'class' | 'personal';
    name: string;
  }) => Promise<Workspace>;
};

type ActorFixtures = {
  ownerPage: Page;
  editorPage: Page;
  viewerPage: Page;
  otherPage: Page;
  anonymousPage: Page;
  ownerApi: APIRequestContext;
  editorApi: APIRequestContext;
  viewerApi: APIRequestContext;
  otherApi: APIRequestContext;
  anonymousApi: APIRequestContext;
  materialFactory: MaterialFactory;
  seed: typeof seed;
  workspaceFactory: WorkspaceFactory;
};

/**
 * Identity comes from headers the Vite proxy forwards to the Go gateway. The
 * app itself only ever attaches a Clerk token, so the E2E headers have to be
 * injected at the network layer, for every `/api` request the page makes.
 *
 * The pattern has to stay this narrow. Every intercepted request is a round
 * trip through the test process, and the dev server serves ~500 modules per
 * page: matching `**\/*` put a thousand of those round trips in front of the
 * editor's lazy chunk and pushed page load past the assertion budget whenever
 * several workers loaded the editor at once.
 */
export async function pageAs(browser: Browser, userId: string) {
  const context = await browser.newContext();
  const appOrigin = new URL(process.env.E2E_BASE_URL!).origin;
  const headers = e2eHeaders(userId);
  await context.route(`${appOrigin}/api/**`, async (route) => {
    const request = route.request();
    await route.continue({ headers: { ...request.headers(), ...headers } });
  });
  return { context, page: await context.newPage() };
}

export const test = base.extend<ActorFixtures>({
  anonymousApi: async ({ playwright }, use) => {
    const api = await playwright.request.newContext({
      baseURL: process.env.E2E_API_URL!,
    });
    await use(api);
    await api.dispose();
  },

  anonymousPage: async ({ browser }, use) => {
    const context = await browser.newContext();
    await use(await context.newPage());
    await context.close();
  },

  editorApi: async ({ playwright }, use) => {
    const api = await playwright.request.newContext({
      baseURL: process.env.E2E_API_URL!,
      extraHTTPHeaders: e2eHeaders(users.editor),
    });
    await use(api);
    await api.dispose();
  },

  editorPage: async ({ browser }, use) => {
    const { context, page } = await pageAs(browser, users.editor);
    await use(page);
    await context.close();
  },

  materialFactory: async ({ ownerApi }, use) => {
    const materialIds: string[] = [];
    await use({
      createNote: async ({ blockId, body, title, workspaceId }) => {
        const response = await ownerApi.post(
          `/api/workspaces/${workspaceId}/materials`,
          {
            data: {
              content: {
                schemaVersion: 1,
                value: [
                  {
                    children: [{ text: body }],
                    id: blockId,
                    type: 'p',
                  },
                ],
              },
              kind: 'note',
              // Trash retains names, so retries need a fresh fixture name.
              title: `${title} ${randomUUID()}`,
            },
          }
        );
        if (response.status() !== 201) {
          throw new Error(
            `Failed to create E2E material (${response.status()}): ${await response.text()}`
          );
        }
        const material = (await response.json()) as Material;
        materialIds.push(material.id);
        return material;
      },
    });
    for (const materialId of materialIds.reverse()) {
      const response = await ownerApi.delete(`/api/materials/${materialId}`);
      // A test may delete its own fixture to prove the permission.
      if (response.status() !== 204 && response.status() !== 404) {
        throw new Error(
          `Failed to clean up E2E material ${materialId}: ${response.status()}`
        );
      }
    }
  },

  otherApi: async ({ playwright }, use) => {
    const api = await playwright.request.newContext({
      baseURL: process.env.E2E_API_URL!,
      extraHTTPHeaders: e2eHeaders(users.other),
    });
    await use(api);
    await api.dispose();
  },

  otherPage: async ({ browser }, use) => {
    const { context, page } = await pageAs(browser, users.other);
    await use(page);
    await context.close();
  },

  ownerApi: async ({ playwright }, use) => {
    const api = await playwright.request.newContext({
      baseURL: process.env.E2E_API_URL!,
      extraHTTPHeaders: e2eHeaders(users.owner),
    });
    await use(api);
    await api.dispose();
  },

  ownerPage: async ({ browser }, use) => {
    const { context, page } = await pageAs(browser, users.owner);
    await use(page);
    await context.close();
  },
  // biome-ignore lint/correctness/noEmptyPattern: Playwright requires object destructuring for fixture dependencies.
  seed: async ({}, use) => {
    await use(seed);
  },

  viewerApi: async ({ playwright }, use) => {
    const api = await playwright.request.newContext({
      baseURL: process.env.E2E_API_URL!,
      extraHTTPHeaders: e2eHeaders(users.viewer),
    });
    await use(api);
    await api.dispose();
  },

  viewerPage: async ({ browser }, use) => {
    const { context, page } = await pageAs(browser, users.viewer);
    await use(page);
    await context.close();
  },

  workspaceFactory: async ({ ownerApi }, use) => {
    const workspaceIds: string[] = [];
    await use({
      create: async ({ kind, name }) => {
        const response = await ownerApi.post('/api/workspaces', {
          data: { kind, name },
        });
        if (response.status() !== 201) {
          throw new Error(
            `Failed to create E2E workspace (${response.status()}): ${await response.text()}`
          );
        }
        const workspace = (await response.json()) as Workspace;
        workspaceIds.push(workspace.id);
        return workspace;
      },
    });
    for (const workspaceId of workspaceIds.reverse()) {
      const response = await ownerApi.delete(`/api/workspaces/${workspaceId}`);
      if (response.status() !== 204) {
        throw new Error(
          `Failed to clean up E2E workspace ${workspaceId}: ${response.status()}`
        );
      }
    }
  },
});

export { expect } from '@playwright/test';
