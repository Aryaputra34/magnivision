import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  hashHostComponent,
  hashMachineFingerprint,
} from '@magnivision/license';
import { runCli } from './cli';

describe('CLI machine-id commands', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mv-cli-mid-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it('write-machine-id hashes host files atomically and machine-id prints the stored hash', async () => {
    const midFile = join(dir, 'host-machine-id');
    const uuidFile = join(dir, 'host-product-uuid');
    const outFile = join(dir, 'out', 'machine-id');
    writeFileSync(midFile, 'aaaa1111bbbb2222cccc3333dddd4444\n');
    writeFileSync(uuidFile, '550E8400-E29B-41D4-A716-446655440000\n');

    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    const writeCode = await runCli(
      [
        'write-machine-id',
        '--out',
        outFile,
        '--host-ids-out',
        join(dir, 'out', 'host-ids.json'),
        '--nvidia-gpus-dir',
        join(dir, 'no-nvidia'),
        '--machine-id-path',
        midFile,
        '--product-uuid-path',
        uuidFile,
      ],
      {},
    );
    expect(writeCode).toBe(0);

    const expected = hashMachineFingerprint({
      machineId: 'aaaa1111bbbb2222cccc3333dddd4444',
      productUuid: '550E8400-E29B-41D4-A716-446655440000',
    });
    expect(readFileSync(outFile, 'utf8').trim()).toBe(expected);

    logSpy.mockClear();
    const readCode = await runCli(['machine-id', '--file', outFile], {});
    expect(readCode).toBe(0);
    expect(logSpy).toHaveBeenCalledWith(expected);
  });

  it('write-machine-id returns 1 when neither host identity file exists', async () => {
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const code = await runCli(
      [
        'write-machine-id',
        '--out',
        join(dir, 'out', 'machine-id'),
        '--machine-id-path',
        join(dir, 'missing-1'),
        '--product-uuid-path',
        join(dir, 'missing-2'),
      ],
      {},
    );
    expect(code).toBe(1);
    expect(errSpy).toHaveBeenCalled();
  });

  it('write-machine-id also writes v2 host-ids.json and host-ids prints it', async () => {
    const midFile = join(dir, 'host-machine-id');
    const uuidFile = join(dir, 'host-product-uuid');
    const gpusDir = join(dir, 'nvidia', 'gpus');
    const outFile = join(dir, 'out', 'machine-id');
    const hostIdsFile = join(dir, 'out', 'host-ids.json');
    writeFileSync(midFile, 'aaaa1111bbbb2222cccc3333dddd4444\n');
    // placeholder DMI value: left out of the v2 host IDs, still part of the v1 hash
    writeFileSync(uuidFile, '03000200-0400-0500-0006-000700080009\n');
    mkdirSync(join(gpusDir, 'gpu0'), { recursive: true });
    writeFileSync(
      join(gpusDir, 'gpu0', 'information'),
      'Model: \t\t NVIDIA RTX A4000\nGPU UUID: \t GPU-8F3C1A2B-0000-1111-2222-333344445555\n',
    );

    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const code = await runCli(
      [
        'write-machine-id',
        '--out',
        outFile,
        '--host-ids-out',
        hostIdsFile,
        '--nvidia-gpus-dir',
        gpusDir,
        '--machine-id-path',
        midFile,
        '--product-uuid-path',
        uuidFile,
      ],
      {},
    );
    expect(code).toBe(0);
    expect(readFileSync(outFile, 'utf8').trim()).toBe(
      hashMachineFingerprint({
        machineId: 'aaaa1111bbbb2222cccc3333dddd4444',
        productUuid: '03000200-0400-0500-0006-000700080009',
      }),
    );
    const expected = {
      v: 2,
      machineId: hashHostComponent(
        'machine-id',
        'aaaa1111bbbb2222cccc3333dddd4444',
      ),
      gpus: [
        hashHostComponent('gpu', 'GPU-8f3c1a2b-0000-1111-2222-333344445555'),
      ],
    };
    expect(JSON.parse(readFileSync(hostIdsFile, 'utf8'))).toEqual(expected);

    logSpy.mockClear();
    expect(await runCli(['host-ids', '--file', hostIdsFile], {})).toBe(0);
    expect(logSpy).toHaveBeenCalledWith(JSON.stringify(expected));
  });
});
