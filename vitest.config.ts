import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/** The SDK is the bot's cryptography and protocol logic, so all of src/ is held at the logic bar. */
const LOGIC = { lines: 90, statements: 90, functions: 90, branches: 90 };

export default defineConfig({
    resolve: {
        alias: { '@nickbur/hushgard-bot-sdk': fileURLToPath(new URL('./src/index.ts', import.meta.url)) },
    },
    test: {
        environment: 'node',
        include: ['src/**/*.test.ts', 'examples/**/*.test.ts', 'scripts/**/*.test.mjs'],
        env: { TZ: 'UTC' },
        // The encrypted store derives its key with Argon2id at its real cost.
        testTimeout: 20_000,
        coverage: {
            enabled: true,
            provider: 'v8',
            include: ['src/**/*.ts', 'scripts/unslop-check.mjs'],
            // Test code itself: the tests next to the code and the fake node they share.
            exclude: ['src/**/*.test.ts', 'src/testing/**'],
            reporter: ['text-summary'],
            // `build` fails below these.
            thresholds: {
                // Each file on its own as well: a new module without tests fails `build` instead of hiding in the total.
                perFile: { lines: 80, statements: 80, functions: 80, branches: 80 },
                ...LOGIC,
                'src/**': LOGIC,
            },
        },
    },
});
