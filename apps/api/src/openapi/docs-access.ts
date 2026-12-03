import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { roleAtLeast } from '../auth/actor';
import type { ActorResolver } from '../auth/actor-resolver';
import type { Role } from '../generated/prisma/enums';

/** The full Swagger UI page, its assets and the document, whatever the format. */
export const DOCS_PATHS = ['/api/docs', '/api/docs-json', '/api/docs-yaml'];

/** The Public Integration Swagger UI page, its assets and the document. */
export const INTEGRATION_DOCS_PATHS = [
  '/api/integration-docs',
  '/api/integration-docs-json',
  '/api/integration-docs-yaml',
];

/**
 * SWAGGER=superadmin: only a session or API token with at least `minRole` sees the docs.
 * Everyone else gets the 404 of a route that does not exist, so the docs' presence is not revealed either.
 */
export function docsAccess(
  resolver: ActorResolver,
  minRole: Role = 'SUPERADMIN',
): RequestHandler {
  // a failing lookup (Redis or Postgres down) hides the docs as well
  const isAllowed = (req: Request): Promise<boolean> =>
    resolver
      .resolve(req)
      .then((actor) => actor !== null && roleAtLeast(actor.role, minRole))
      .catch(() => false);

  return (req: Request, res: Response, next: NextFunction): void => {
    void isAllowed(req).then((allowed) => {
      if (allowed) {
        next();
        return;
      }
      res.status(404).json({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: `Cannot ${req.method} ${req.path}`,
      });
    });
  };
}
