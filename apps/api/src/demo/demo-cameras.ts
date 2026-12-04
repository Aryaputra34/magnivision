import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Role } from '../generated/prisma/enums';

/** The engine group of the demo cameras: the real engine on `default` never runs them. */
export const DEMO_GROUP = 'demo';

export type DemoCameraUseCase = {
  useCase: string;
  targetFps?: number;
  settings: object;
};

export type DemoCamera = {
  id: string;
  name: string;
  area?: string;
  streamFile: string;
  useCases: DemoCameraUseCase[];
};

/** The single-usecase demo cameras, one per assignable use case. */
const SINGLE_USE_CASES: [useCase: string, name: string, area: string][] = [
  ['cashier_presence', 'Demo cashier desk', 'Retail'],
  ['horse_riding', 'Demo pony rides', 'Recreation'],
  ['restaurant_counter', 'Demo restaurant counter', 'Food Court'],
  ['restaurant_table', 'Demo restaurant tables', 'Food Court'],
  ['vehicle_gate', 'Demo vehicle gate', 'Main Gate'],
];

/** The valid example settings of a use case in the contracts package (`current_rules.json`). */
function exampleSettings(useCase: string): object {
  const contracts = dirname(
    require.resolve('@magnivision/contracts/package.json'),
  );
  const file = join(
    contracts,
    'usecases',
    useCase,
    'examples',
    'settings',
    'valid',
    'current_rules.json',
  );
  return JSON.parse(readFileSync(file, 'utf8')) as object;
}

/** Five single-use-case cameras (`demo_<use case>`) plus one multi-use-case camera (`demo_restaurant_hub`). */
export const DEMO_CAMERAS: DemoCamera[] = [
  ...SINGLE_USE_CASES.map(([useCase, name, area]) => ({
    id: `demo_${useCase}`,
    name,
    area,
    streamFile: `demo/${useCase}.mp4`,
    useCases: [{ useCase, targetFps: 5, settings: exampleSettings(useCase) }],
  })),
  {
    id: 'demo_restaurant_hub',
    name: 'Demo restaurant hub',
    area: 'Food Court',
    streamFile: 'demo/restaurant_counter.mp4',
    useCases: [
      {
        useCase: 'restaurant_counter',
        targetFps: 2,
        settings: exampleSettings('restaurant_counter'),
      },
      {
        useCase: 'restaurant_table',
        targetFps: 1,
        settings: exampleSettings('restaurant_table'),
      },
    ],
  },
];

export const DEMO_USERS: {
  username: 'demo-superadmin' | 'demo-manager' | 'demo-user';
  name: string;
  role: Role;
}[] = [
  { username: 'demo-superadmin', name: 'Demo Superadmin', role: 'SUPERADMIN' },
  { username: 'demo-manager', name: 'Demo Manager', role: 'MANAGER' },
  { username: 'demo-user', name: 'Demo User', role: 'USER' },
];
