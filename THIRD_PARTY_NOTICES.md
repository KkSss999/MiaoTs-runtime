# Third-party notices

The bundled tokenizer data in `packages/agent/src/foundation/model/tokenizers/` derives from DeepSeek's [V4 Flash tokenizer](https://huggingface.co/deepseek-ai/DeepSeek-V4-Flash/tree/60d8d70770c6776ff598c94bb586a859a38244f1) and [V4.1 Flash tokenizer](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash/tree/314113f8a7dadb388215396ba5fbee2c610a04d6). Both source model repositories declare MIT licensing. The source files preserve the copyright and MIT permission notice, reproduced below for packaged distributions.

MIT License

Copyright (c) 2023 DeepSeek

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.



## Third-party source notice

Some source portions include adaptations and retain the following MIT license notice.

MIT License

Copyright (c) 2025 Mario Zechner

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Installed runtime dependencies

The following exact versions are external dependencies of the locally prepared package; the isolated npm dependency tree reported no further runtime dependencies. Their installed packages retain their own license files. This inventory covers the locked build checked on 2026-12-03, not future version resolutions.

| Package | Version | Declared license | Packaged notice |
| --- | --- | --- | --- |
| @huggingface/tokenizers | 0.2.0 | Apache-2.0 | LICENSE |
| gpt-tokenizer | 4.1.0 | MIT | LICENSE; data/Unicode-LICENSE.txt |
| jiti | 2.6.1 | MIT | LICENSE |
| typebox | 1.3.7 | MIT | license |
| yaml | 2.9.0 | ISC | LICENSE |
| zod | 4.6.6 | MIT | LICENSE |

`gpt-tokenizer` also includes Unicode data under the Unicode License V3; preserve its `data/Unicode-LICENSE.txt` when distributing that dependency. Build and test dependencies are not part of the prepared runtime package and retain their own licenses in the source installation.
