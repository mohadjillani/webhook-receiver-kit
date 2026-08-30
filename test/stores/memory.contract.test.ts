import { MemoryVersionStore } from '../../src/ordering.js';
import { MemoryArchiveStore, MemoryDedupeStore } from '../../src/stores/memory.js';
import {
  describeArchiveContract,
  describeDedupeContract,
  describeDuplicateRace,
  describeVersionContract,
} from './contract.js';

describeDedupeContract('memory', { create: () => new MemoryDedupeStore() });
describeArchiveContract('memory', { create: () => new MemoryArchiveStore() });
describeDuplicateRace('memory', { create: () => new MemoryDedupeStore() });
describeVersionContract('memory', { create: () => new MemoryVersionStore() });
