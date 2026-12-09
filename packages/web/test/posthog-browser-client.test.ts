import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { posthogBeforeSend } from '../utils/posthogBeforeSend';
import { configureBrowserPostHogRuntime } from '../utils/posthogBrowserClient';

describe('configureBrowserPostHogRuntime', () => {
  it('installs function config after the serialized Nuxt module config', () => {
    const configs: Record<string, unknown>[] = [];
    const registered: Record<string, unknown>[] = [];
    let optedOut = false;

    configureBrowserPostHogRuntime(
      {
        set_config: (config) => configs.push(config),
        register: (properties) => registered.push(properties),
        opt_out_capturing: () => {
          optedOut = true;
        },
      },
      'staging',
    );

    assert.equal(configs.length, 1);
    assert.equal(configs[0]?.before_send, posthogBeforeSend);
    assert.deepEqual(registered, [{ $environment: 'staging' }]);
    assert.equal(optedOut, true);
  });
});
