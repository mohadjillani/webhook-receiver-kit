import { MemoryArchiveStore, MemoryDedupeStore } from '../../src/stores/memory.js';
import {
  describeArchiveContract,
  describeDedupeContract,
  describeDuplicateRace,
} from './contract.js';

describeDedupeContract('memory', { create: () => new MemoryDedupeStore() });
describeArchiveContract('memory', { create: () => new MemoryArchiveStore() });
describeDuplicateRace('memory', { create: () => new MemoryDedupeStore() });
