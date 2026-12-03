import { Type } from 'typebox';
import type { ExtensionAPI } from '@miao/agent';
import { expectTypeOf } from './assert-types';

/**
 * What an extension author can rely on, checked by the compiler.
 *
 * These assertions used to sit inside the runtime suite, where nothing typechecked them. They are
 * here instead, in a file `tsc` reads and nothing runs, so an inference change that breaks the
 * extension surface fails the build rather than the suite pretending to pass.
 *
 * `extension-api.test.ts` still runs the same registrations; this file only states their types.
 */
export function extensionApiTypes(api: ExtensionAPI): void {
  api.registerTool({
    name: 'weather',
    description: 'Weather',
    parameters: Type.Object({ city: Type.String() }),
    execute: async ({ city }) => {
      expectTypeOf(city).toEqualTypeOf<string>();
      expectTypeOf(city).not.toEqualTypeOf<number>();
      return { content: [{ type: 'text', text: city.toUpperCase() }], details: {} };
    },
  });

  api.on('tool_execution_end', async (event) => {
    expectTypeOf(event.toolName).toEqualTypeOf<string>();
    expectTypeOf(event.isError).toEqualTypeOf<boolean>();
    // The payload is handed to the author untyped by way of `unknown`, never silently widened.
    expectTypeOf(event).toMatchTypeOf<{ toolName: string; isError: boolean }>();
  });

  api.on('before_tool_call', async (event) => {
    expectTypeOf(event.value.toolCall.name).toEqualTypeOf<string>();
  });

  api.on('message_start', async (event) => {
    expectTypeOf(event.type).toEqualTypeOf<'message_start'>();
  });
}
