import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { Actor } from '../auth/actor';
import type { PrismaService } from '../prisma/prisma.service';
import { CameraAccessService } from './camera-access.service';

const makePrisma = (row: unknown) => {
  const findUnique = jest.fn().mockResolvedValue(row);
  return {
    prisma: {
      user: { findUnique },
    } as unknown as PrismaService,
    findUnique,
  };
};

const userActor = (id = 'u1'): Actor => ({
  type: 'user',
  id,
  name: 'Operator',
  role: 'USER',
});

describe('CameraAccessService', () => {
  it('grants all cameras to SUPERADMIN, MANAGER, and API tokens without querying DB', async () => {
    const { prisma, findUnique } = makePrisma(null);
    const service = new CameraAccessService(prisma);

    await expect(
      service.scopeFor({
        type: 'user',
        id: 's1',
        name: 'S',
        role: 'SUPERADMIN',
      }),
    ).resolves.toEqual({ all: true });
    await expect(
      service.scopeFor({ type: 'user', id: 'm1', name: 'M', role: 'MANAGER' }),
    ).resolves.toEqual({ all: true });
    await expect(
      service.scopeFor({ type: 'token', id: 't1', name: 'POS', role: 'USER' }),
    ).resolves.toEqual({ all: true });
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('grants all cameras when USER has allCamerasAccess=true', async () => {
    const { prisma, findUnique } = makePrisma({
      allCamerasAccess: true,
      cameraAccess: [],
      cameraGroupAccess: [],
    });
    const service = new CameraAccessService(prisma);

    await expect(service.scopeFor(userActor())).resolves.toEqual({ all: true });
    await expect(service.canAccess(userActor(), 'cam_a')).resolves.toBe(true);
    // Cached on second read
    expect(findUnique).toHaveBeenCalledTimes(1);
  });

  it('enforces Model B strict cameraIds & groupIds when allCamerasAccess=false', async () => {
    const { prisma } = makePrisma({
      allCamerasAccess: false,
      cameraAccess: [{ cameraId: 'cam_a' }, { cameraId: 'cam_c' }],
      cameraGroupAccess: [{ groupId: 'grp_1' }],
    });
    const service = new CameraAccessService(prisma);

    const scope = await service.scopeFor(userActor());
    expect(scope.all).toBe(false);
    if (!scope.all) {
      expect([...scope.cameraIds]).toEqual(['cam_a', 'cam_c']);
      expect([...scope.groupIds]).toEqual(['grp_1']);
    }

    await expect(service.canAccess(userActor(), 'cam_a')).resolves.toBe(true);
    await expect(service.canAccess(userActor(), 'cam_b')).resolves.toBe(false);
    await expect(service.assertCanAccess(userActor(), 'cam_b')).rejects.toThrow(
      NotFoundException,
    );
  });

  it('computes silent intersections cleanly including empty result', async () => {
    const { prisma } = makePrisma({
      allCamerasAccess: false,
      cameraAccess: [{ cameraId: 'cam_a' }],
      cameraGroupAccess: [],
    });
    const service = new CameraAccessService(prisma);

    await expect(
      service.intersectCameraIds(userActor(), undefined),
    ).resolves.toEqual({ all: false, cameraIds: ['cam_a'], empty: false });
    await expect(
      service.intersectCameraIds(userActor(), ['cam_a', 'cam_b']),
    ).resolves.toEqual({ all: false, cameraIds: ['cam_a'], empty: false });
    await expect(
      service.intersectCameraIds(userActor(), ['cam_b']),
    ).resolves.toEqual({ all: false, cameraIds: [], empty: true });
  });

  it('invalidates cache and emits changed$ notifications', async () => {
    const { prisma, findUnique } = makePrisma({
      allCamerasAccess: false,
      cameraAccess: [{ cameraId: 'cam_a' }],
      cameraGroupAccess: [],
    });
    const service = new CameraAccessService(prisma);
    const events: unknown[] = [];
    service.changed$.subscribe((e) => events.push(e));

    await service.scopeFor(userActor('u1'));
    service.invalidateUser('u1');
    await service.scopeFor(userActor('u1'));

    expect(findUnique).toHaveBeenCalledTimes(2);
    expect(events).toEqual([{ userId: 'u1' }]);
  });

  it('validates Caddy WebRTC X-Forwarded-Uri for main, _sub, and _sub-suffixed camera IDs', async () => {
    const { prisma } = makePrisma({
      allCamerasAccess: false,
      cameraAccess: [{ cameraId: 'cam_a' }, { cameraId: 'gate_sub' }],
      cameraGroupAccess: [],
    });
    const service = new CameraAccessService(prisma);

    // No header -> allowed
    await expect(
      service.assertCanAccessWebRtcUri(userActor(), undefined),
    ).resolves.toBeUndefined();
    // Main stream allowed
    await expect(
      service.assertCanAccessWebRtcUri(
        userActor(),
        '/media/webrtc/mv_cam_a/whep',
      ),
    ).resolves.toBeUndefined();
    // Sub stream allowed
    await expect(
      service.assertCanAccessWebRtcUri(
        userActor(),
        '/media/webrtc/mv_cam_a_sub/whep/1234-abcd',
      ),
    ).resolves.toBeUndefined();
    // Camera whose own ID ends in _sub (main and its _sub substream)
    await expect(
      service.assertCanAccessWebRtcUri(
        userActor(),
        '/media/webrtc/mv_gate_sub/whep',
      ),
    ).resolves.toBeUndefined();
    await expect(
      service.assertCanAccessWebRtcUri(
        userActor(),
        '/media/webrtc/mv_gate_sub_sub/whep',
      ),
    ).resolves.toBeUndefined();
    // Forbidden camera -> 403
    await expect(
      service.assertCanAccessWebRtcUri(
        userActor(),
        '/media/webrtc/mv_cam_b/whep',
      ),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      service.assertCanAccessWebRtcUri(
        userActor(),
        '/media/webrtc/mv_cam_b_sub/whep',
      ),
    ).rejects.toThrow(ForbiddenException);
  });
});
