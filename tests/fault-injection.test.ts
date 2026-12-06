import { describe, test } from 'node:test';
import { registerDeliveryFaultCases } from './fault-delivery-cases.ts';
import { registerDispatchFaultCases } from './fault-dispatch-cases.ts';
import { registerStateFaults } from './fault-state-cases.ts';

describe('V0.3 zero-token faults', { concurrency: 3 }, () => {
  registerDeliveryFaultCases();
  registerDispatchFaultCases();
  registerStateFaults(test);
});
