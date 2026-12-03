import { INestApplication } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import {
  DocumentBuilder,
  type OpenAPIObject,
  SwaggerModule,
} from '@nestjs/swagger';
import { IS_PUBLIC_KEY } from '../auth/decorators';
import { ApiErrorBody } from '../common/errors';
import { ENV, type Env } from '../config/env';

export const INTEGRATION_TAG = 'Integration';

const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** `CamerasController.list` → `camerasList`, so the generated hooks read `useCamerasList`. */
export const operationId = (controllerKey: string, methodKey: string) =>
  lowerFirst(controllerKey.replace(/Controller$/, '')) + upperFirst(methodKey);

export function swaggerConfig(
  appName = 'MagniVision',
): Omit<OpenAPIObject, 'paths'> {
  return new DocumentBuilder()
    .setTitle(`${appName} API`)
    .setVersion('1')
    .addCookieAuth(
      'zoo_session',
      { type: 'apiKey', in: 'cookie' },
      'zoo_session',
    )
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'zv_ API token',
      },
      'bearer',
    )
    .addSecurityRequirements('zoo_session')
    .addSecurityRequirements('bearer')
    .build();
}

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
type Operation = {
  operationId?: string;
  tags?: string[];
  parameters?: unknown[];
  requestBody?: unknown;
  responses: Record<string, unknown>;
  security?: unknown[];
};

const ERROR_CONTENT = {
  'application/json': {
    schema: { $ref: '#/components/schemas/ApiErrorBody' },
  },
};

/** The operation ids of every `@Public()` route: they need no login, so no 401 or 403. */
function publicOperationIds(app: INestApplication): Set<string> {
  const ids = new Set<string>();
  for (const module of app.get(ModulesContainer).values()) {
    for (const { metatype } of module.controllers.values()) {
      if (typeof metatype !== 'function') continue;
      const classPublic = Reflect.getMetadata(IS_PUBLIC_KEY, metatype) === true;
      const proto = metatype.prototype as Record<string, unknown>;
      for (const key of Object.getOwnPropertyNames(proto)) {
        const handler = proto[key];
        if (key === 'constructor' || typeof handler !== 'function') continue;
        const methodPublic =
          Reflect.getMetadata(IS_PUBLIC_KEY, handler) === true;
        if (classPublic || methodPublic) {
          ids.add(operationId(metatype.name, key));
        }
      }
    }
  }
  return ids;
}

/**
 * Every operation lists the error shape for the statuses any route can answer: 400 when it takes
 * input, 401 and 403 unless public, 404 when the path names a resource. Routes that can answer
 * 409 declare it with `@ApiConflictResponse`.
 */
function addErrorResponses(doc: OpenAPIObject, publicIds: Set<string>): void {
  for (const [path, item] of Object.entries(doc.paths)) {
    for (const method of HTTP_METHODS) {
      const op = (item as Record<string, Operation | undefined>)[method];
      if (!op) continue;
      const add = (status: string, description: string) => {
        op.responses[status] ??= { description, content: ERROR_CONTENT };
      };
      if (op.requestBody || (op.parameters?.length ?? 0) > 0) {
        add(
          '400',
          'The request is invalid (VALIDATION_FAILED, SETTINGS_INVALID, ...)',
        );
      }
      if (publicIds.has(op.operationId ?? '')) {
        op.security = [];
      } else {
        add('401', 'No valid session or token (UNAUTHENTICATED)');
        add('403', 'The role is too low (FORBIDDEN, ROLE_REQUIRED)');
      }
      if (path.includes('{')) add('404', 'No such resource (NOT_FOUND)');
      op.responses['default'] ??= {
        description: '500 INTERNAL or 503 UNAVAILABLE',
        content: ERROR_CONTENT,
      };
    }
  }
}

export function createOpenApiDocument(app: INestApplication): OpenAPIObject {
  const appName = app.get<Env>(ENV).APP_NAME;
  const doc = SwaggerModule.createDocument(app, swaggerConfig(appName), {
    operationIdFactory: operationId,
    extraModels: [ApiErrorBody],
  });
  addErrorResponses(doc, publicOperationIds(app));
  return doc;
}

const SCHEMA_REF_PREFIX = '#/components/schemas/';

function collectSchemaRefs(node: unknown, out: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) collectSchemaRefs(item, out);
    return;
  }
  if (!node || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (
      key === '$ref' &&
      typeof value === 'string' &&
      value.startsWith(SCHEMA_REF_PREFIX)
    ) {
      out.add(value.slice(SCHEMA_REF_PREFIX.length));
    } else {
      collectSchemaRefs(value, out);
    }
  }
}

/**
 * Filtered OpenAPI document containing only `@ApiTags('Integration')` endpoints and their
 * reachable schemas. Safe to expose to `MANAGER`+ integrators via `/api/integration-docs`.
 */
export function createIntegrationOpenApiDocument(
  app: INestApplication,
): OpenAPIObject {
  const appName = app.get<Env>(ENV).APP_NAME;
  const doc = createOpenApiDocument(app);

  const filteredPaths: OpenAPIObject['paths'] = {};
  for (const [path, item] of Object.entries(doc.paths)) {
    const kept: Record<string, unknown> = {};
    let hasMethod = false;
    for (const method of HTTP_METHODS) {
      const op = (item as Record<string, Operation | undefined>)[method];
      if (op?.tags?.includes(INTEGRATION_TAG)) {
        kept[method] = op;
        hasMethod = true;
      }
    }
    if (hasMethod) {
      filteredPaths[path] = kept;
    }
  }

  const allSchemas = doc.components?.schemas ?? {};
  const needed = new Set<string>(['ApiErrorBody']);
  collectSchemaRefs(filteredPaths, needed);

  const queue = [...needed];
  while (queue.length > 0) {
    const name = queue.pop()!;
    const schema = allSchemas[name];
    if (!schema) continue;
    const refs = new Set<string>();
    collectSchemaRefs(schema, refs);
    for (const ref of refs) {
      if (!needed.has(ref)) {
        needed.add(ref);
        queue.push(ref);
      }
    }
  }

  const prunedSchemas: Record<string, unknown> = {};
  for (const name of Object.keys(allSchemas)) {
    if (needed.has(name)) {
      prunedSchemas[name] = allSchemas[name];
    }
  }

  return {
    ...doc,
    info: {
      ...doc.info,
      title: `${appName} Integration API`,
      description: [
        'Public REST & Webhook integration endpoints for third-party systems (ERP, POS, BI).',
        '',
        'Authentication uses a Bearer API token (`Authorization: Bearer zv_...`) or session cookie:',
        '- `USER` API tokens have read-only access to cameras, status, use cases, events, intervals, and reports.',
        '- `MANAGER` (or `SUPERADMIN`) tokens can also manage and test webhook endpoints.',
        '',
        'Webhook deliveries send JSON with `payloadVersion: 1`, filter `eventTypes` using qualified `<useCase>.<type>` names,',
        'and include `X-Webhook-Id`, `X-Event-Id`, `X-Webhook-Timestamp` (unix ms), and',
        '`X-Signature-256: sha256=<hmac_sha256(secret, "${timestamp}.${rawBody}")>`.',
      ].join('\n'),
    },
    tags: [
      {
        name: INTEGRATION_TAG,
        description: 'Stable third-party integration endpoints',
      },
    ],
    paths: filteredPaths,
    components: {
      ...doc.components,
      schemas: prunedSchemas as NonNullable<
        OpenAPIObject['components']
      >['schemas'],
    },
  };
}
