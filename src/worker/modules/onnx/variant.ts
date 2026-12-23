import { hasExnref } from '../../../shared/jspi.ts'

// Match the JS bindings, on-demand download and dsh-get.
export const onnxVariant = hasExnref() ? 'jspi' : 'asyncify'
