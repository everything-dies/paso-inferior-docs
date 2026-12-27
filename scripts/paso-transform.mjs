import crypto from 'node:crypto'
import * as parser from '@babel/parser'
import traverseModule from '@babel/traverse'
import generateModule from '@babel/generator'
import * as t from '@babel/types'

const traverse = traverseModule.default ?? traverseModule
const generate = generateModule.default ?? generateModule

const MACRO_SOURCE = '@everything-dies/paso-inferior'
const NATIVE_FIELD_TAGS = new Set(['input', 'select', 'textarea'])
const FIELD_FOR_NAME_METHODS = new Set([
  'setError',
  'clearErrors',
  'setValue',
  'getValues',
  'trigger',
  'setFocus',
  'resetField',
  'getFieldState',
  'watch',
])
const RHF_RETURN_KEYS = new Set([
  'watch',
  'getValues',
  'getFieldState',
  'setError',
  'clearErrors',
  'setValue',
  'trigger',
  'formState',
  'resetField',
  'reset',
  'handleSubmit',
  'unregister',
  'control',
  'register',
  'setFocus',
  'subscribe',
  'select',
  'getErrors',
  'setValues',
  'resetDefaultValues',
])
const FORM_STATE_SHORTCUTS = new Set([
  'isDirty',
  'isLoading',
  'isSubmitted',
  'isSubmitSuccessful',
  'isSubmitting',
  'isValidating',
  'isValid',
  'disabled',
  'submitCount',
  'isReady',
])
const USE_FORM_OPTION_PROPS = new Set([
  'schema',
  'resolver',
  'defaultValues',
  'values',
  'mode',
  'reValidateMode',
  'criteriaMode',
  'shouldFocusError',
  'delayError',
  'shouldUnregister',
  'shouldUseNativeValidation',
  'progressive',
  'context',
  'onSubmit',
  'onInvalid',
  'resetOptions',
  'errors',
  'formControl',
])
const CONTROLLER_OPTION_PROPS = new Set(['shouldUnregister', 'disabled', 'defaultValue', 'rules', 'exact'])
const ARRAY_METHODS = new Set([
  'append',
  'prepend',
  'insert',
  'remove',
  'swap',
  'move',
  'update',
  'replace',
])
const MACRO_ONLY_TYPES = new Set([
  'FieldHandle',
  'FieldHandles',
  'FieldRef',
  'ArrayRowHandle',
  'ArrayFieldHandle',
  'ObjectFieldHandle',
  'MacroFormReturn',
  'FormHandle',
])

export class MacroTransformError extends SyntaxError {
  constructor(code, message, { filename = 'fixture.tsx', loc = null } = {}) {
    const pos = loc ? ` (${filename}:${loc.start.line}:${loc.start.column + 1})` : ` (${filename})`
    super(`[${code}] ${message}${pos}`)
    this.name = 'MacroTransformError'
    this.code = code
    this.filename = filename
    this.loc = loc
  }
}

function getPropKeyName(prop) {
  if (t.isIdentifier(prop.key) && !prop.computed) return prop.key.name
  if (t.isStringLiteral(prop.key)) return prop.key.value
  return null
}

function segmentsToPathExpr(segments) {
  const hasDynamic = segments.some((s) => typeof s !== 'string')
  if (!hasDynamic) {
    return t.stringLiteral(segments.join('.'))
  }
  const quasis = []
  const expressions = []
  let currentText = ''
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    if (typeof seg === 'string') {
      currentText += (currentText.length > 0 || expressions.length > 0 ? '.' : '') + seg
    } else {
      const prefix = currentText + (currentText.length > 0 || expressions.length > 0 ? '.' : '')
      quasis.push(t.templateElement({ raw: prefix, cooked: prefix }, false))
      expressions.push(t.cloneNode(seg))
      currentText = ''
    }
  }
  quasis.push(t.templateElement({ raw: currentText, cooked: currentText }, true))
  return t.templateLiteral(quasis, expressions)
}

function segmentsToKey(segments) {
  return segments.map((s) => (typeof s === 'string' ? s : `\${${s.name}}`)).join('.')
}

function buildErrorMessageAccess(errorsIdent, segments) {
  let expr = t.cloneNode(errorsIdent)
  for (const seg of segments) {
    if (typeof seg === 'string') {
      if (t.isValidIdentifier(seg)) {
        expr = t.optionalMemberExpression(expr, t.identifier(seg), false, true)
      } else {
        expr = t.optionalMemberExpression(expr, t.stringLiteral(seg), true, true)
      }
    } else {
      expr = t.optionalMemberExpression(expr, t.cloneNode(seg), true, true)
    }
  }
  return t.optionalMemberExpression(expr, t.identifier('message'), false, true)
}

function jsxMemberToExpr(node) {
  if (t.isJSXIdentifier(node)) return t.identifier(node.name)
  if (t.isJSXMemberExpression(node)) {
    return t.memberExpression(jsxMemberToExpr(node.object), t.identifier(node.property.name))
  }
  return null
}

function isLowercaseHtmlTag(tagName) {
  return /^[a-z]/.test(tagName)
}

function computeFileHash(filename, code) {
  // Content-dependent hash makes it mathematically impossible for consumer source
  // to collide with generated identifiers (typing the hash changes the hash).
  return crypto
    .createHash('sha256')
    .update(filename)
    .update('\0')
    .update(code)
    .digest('hex')
    .slice(0, 8)
}

export function transformSource(
  code,
  { filename = 'fixture.tsx', macroSource = MACRO_SOURCE } = {},
) {
  const ast = parser.parse(code, {
    sourceType: 'module',
    plugins: ['typescript', 'jsx'],
    sourceFilename: filename,
  })

  const fileHash = computeFileHash(filename, code)
  const ns = (label) => `rhf_${fileHash}_${label}`
  const fail = (errCode, message, node) => {
    throw new MacroTransformError(errCode, message, {
      filename,
      loc: node?.loc ?? null,
    })
  }

  let programScope = null
  let macroImportPath = null
  let useFormLocalName = null
  let errorMessageLocalName = null
  let controllerLocalName = null
  let formProviderLocalName = null
  let formComponentLocalName = null

  const rhfValueLocalNames = new Map()
  const rhfTypeLocalNames = new Map()
  const extraRhfValueImports = new Map()
  const extraRhfTypeImports = new Map()
  let standardSchemaResolverLocal = null
  let hasFieldHandleTypeRewrite = false
  let usedMacroFormComponent = false

  function collectObjectPatternFields(pattern, prefixSegments, outMap) {
    for (const prop of pattern.properties) {
      if (t.isRestElement(prop)) {
        fail(
          'RHF_REST_FIELDS',
          'Rest destructuring on "fields" is not supported; destructure specific fields or use dot access ("fields.name").',
          prop,
        )
      }
      if (!t.isObjectProperty(prop)) continue
      if (prop.computed && !t.isStringLiteral(prop.key)) {
        fail(
          'RHF_DYNAMIC_DESTRUCTURE',
          'Computed property keys in "fields" destructuring cannot be resolved at build time.',
          prop,
        )
      }
      const keyName = getPropKeyName(prop)
      if (!keyName) {
        fail('RHF_INVALID_FIELD_KEY', 'Unsupported key in "fields" destructuring.', prop)
      }
      const nextSegments = [...prefixSegments, keyName]
      if (t.isAssignmentPattern(prop.value)) {
        fail(
          'RHF_FIELD_DEFAULT_VALUE',
          `Default value on field handle "${nextSegments.join('.')}" is invalid; pass initial values via useForm({ defaultValues }).`,
          prop.value,
        )
      } else if (t.isIdentifier(prop.value)) {
        outMap.set(prop.value.name, nextSegments)
      } else if (t.isObjectPattern(prop.value)) {
        collectObjectPatternFields(prop.value, nextSegments, outMap)
      } else {
        fail(
          'RHF_UNSUPPORTED_FIELD_PATTERN',
          `Unsupported destructuring pattern for field "${nextSegments.join('.')}".`,
          prop.value,
        )
      }
    }
  }

  traverse(ast, {
    Program(progPath) {
      programScope = progPath.scope
    },
    ImportDeclaration(impPath) {
      const src = impPath.node.source.value
      if (src === macroSource) {
        macroImportPath = impPath
        for (const spec of impPath.node.specifiers) {
          if (!t.isImportSpecifier(spec)) continue
          const imported = t.isIdentifier(spec.imported)
            ? spec.imported.name
            : spec.imported.value
          const local = spec.local.name
          const isType = impPath.node.importKind === 'type' || spec.importKind === 'type'
          if (isType) {
            if (!MACRO_ONLY_TYPES.has(imported)) rhfTypeLocalNames.set(imported, local)
            continue
          }
          rhfValueLocalNames.set(imported, local)
          if (imported === 'useForm') useFormLocalName = local
          if (imported === 'ErrorMessage') errorMessageLocalName = local
          if (imported === 'Controller') controllerLocalName = local
          if (imported === 'FormProvider') formProviderLocalName = local
          if (imported === 'Form') formComponentLocalName = local
        }
      } else if (src === 'react-hook-form') {
        for (const spec of impPath.node.specifiers) {
          if (!t.isImportSpecifier(spec)) continue
          const imported = t.isIdentifier(spec.imported)
            ? spec.imported.name
            : spec.imported.value
          const local = spec.local.name
          if (impPath.node.importKind === 'type' || spec.importKind === 'type') {
            rhfTypeLocalNames.set(imported, local)
          } else {
            rhfValueLocalNames.set(imported, local)
          }
        }
      }
    },
  })

  if (!macroImportPath) {
    return { code, changed: false }
  }

  function ensureRhfValueImport(importedName) {
    if (rhfValueLocalNames.has(importedName)) {
      return rhfValueLocalNames.get(importedName)
    }
    if (extraRhfValueImports.has(importedName)) {
      return extraRhfValueImports.get(importedName)
    }
    const localIdent = programScope.generateUidIdentifier(ns(importedName))
    extraRhfValueImports.set(importedName, localIdent.name)
    return localIdent.name
  }

  function ensureRhfTypeImport(importedName) {
    if (rhfTypeLocalNames.has(importedName)) {
      return rhfTypeLocalNames.get(importedName)
    }
    if (extraRhfTypeImports.has(importedName)) {
      return extraRhfTypeImports.get(importedName)
    }
    const localIdent = programScope.generateUidIdentifier(ns(importedName))
    extraRhfTypeImports.set(importedName, localIdent.name)
    return localIdent.name
  }

  function ensureStandardSchemaResolverImport() {
    if (!standardSchemaResolverLocal) {
      standardSchemaResolverLocal = programScope.generateUidIdentifier(
        ns('standardSchemaResolver'),
      ).name
    }
    return standardSchemaResolverLocal
  }

  // Rewrite FieldHandle<T> type annotations
  traverse(ast, {
    TSTypeReference(typePath) {
      if (t.isIdentifier(typePath.node.typeName, { name: 'FieldHandle' })) {
        hasFieldHandleTypeRewrite = true
        const propsTypeName = ensureRhfTypeImport('UseControllerProps')
        typePath.replaceWith(
          t.tsTypeReference(
            t.identifier(propsTypeName),
            t.tsTypeParameterInstantiation([
              t.tsTypeReference(
                t.identifier('Record'),
                t.tsTypeParameterInstantiation([t.tsStringKeyword(), t.tsAnyKeyword()]),
              ),
              t.tsStringKeyword(),
            ]),
          ),
        )
      }
    },
  })

  // Step 1.5: Desugar zero-hook `<Form schema={...} onSubmit={...}>{(f) => ...}</Form>`
  // into a hoisted `useForm(...)` + `<form bind={f}>...</form>` so Step 2 & Step 3 lower it uniformly.
  if (formComponentLocalName) {
    traverse(ast, {
      JSXElement(elPath) {
        const opening = elPath.node.openingElement
        if (!t.isJSXIdentifier(opening.name, { name: formComponentLocalName })) return
        const binding = elPath.scope.getBinding(formComponentLocalName)
        if (!binding || binding.kind !== 'module' || binding.path.parentPath !== macroImportPath) {
          return
        }

        // Preserve RHF v8's native `<Form control={...} action={...} />` untouched
        const hasControlAttr = opening.attributes.some(
          (a) => t.isJSXAttribute(a) && t.isJSXIdentifier(a.name, { name: 'control' }),
        )
        if (hasControlAttr) return

        // Find render-prop function child `{(f) => ...}`
        const nonWhitespaceChildren = elPath.node.children.filter(
          (c) => !(t.isJSXText(c) && c.value.trim() === ''),
        )
        if (
          nonWhitespaceChildren.length !== 1 ||
          !t.isJSXExpressionContainer(nonWhitespaceChildren[0]) ||
          (!t.isArrowFunctionExpression(nonWhitespaceChildren[0].expression) &&
            !t.isFunctionExpression(nonWhitespaceChildren[0].expression))
        ) {
          return
        }

        const fnChild = nonWhitespaceChildren[0].expression
        const param = fnChild.params[0]
        if (!param || (!t.isIdentifier(param) && !t.isObjectPattern(param))) {
          fail(
            'RHF_INVALID_FORM_CHILD',
            '<Form> render child must accept a form handle parameter (e.g. {(f) => ...}).',
            fnChild,
          )
        }

        let bodyExpr = null
        if (t.isBlockStatement(fnChild.body)) {
          if (fnChild.body.body.length === 1 && t.isReturnStatement(fnChild.body.body[0])) {
            bodyExpr = fnChild.body.body[0].argument
          } else {
            fail(
              'RHF_INVALID_FORM_CHILD_BODY',
              '<Form> render child body must return JSX directly.',
              fnChild.body,
            )
          }
        } else {
          bodyExpr = fnChild.body
        }

        const enclosingFn = elPath.getFunctionParent()
        if (!enclosingFn) {
          fail(
            'RHF_FORM_OUTSIDE_COMPONENT',
            '<Form schema={...}> must be rendered inside a React function component.',
            elPath.node,
          )
        }

        // Ensure enclosing arrow function has a BlockStatement so we can hoist `useForm(...)`
        if (t.isArrowFunctionExpression(enclosingFn.node) && !t.isBlockStatement(enclosingFn.node.body)) {
          enclosingFn.node.body = t.blockStatement([t.returnStatement(enclosingFn.node.body)])
        }

        const useFormProps = []
        const htmlAttrs = []
        for (const attr of opening.attributes) {
          if (t.isJSXAttribute(attr) && t.isJSXIdentifier(attr.name)) {
            const attrName = attr.name.name
            if (USE_FORM_OPTION_PROPS.has(attrName)) {
              const val =
                attr.value === null
                  ? t.booleanLiteral(true)
                  : t.isJSXExpressionContainer(attr.value)
                    ? attr.value.expression
                    : attr.value
              useFormProps.push(t.objectProperty(t.identifier(attrName), val))
              continue
            }
          }
          htmlAttrs.push(attr)
        }

        const useFormId = useFormLocalName ?? ensureRhfValueImport('useForm')
        const handleIdent = t.isIdentifier(param)
          ? t.cloneNode(param)
          : enclosingFn.scope.generateUidIdentifier(ns('form_handle'))

        const useFormCall = t.callExpression(t.identifier(useFormId), [
          t.objectExpression(useFormProps),
        ])
        useFormCall.__pasoSynthesizedUseForm = true

        const varDecl = t.variableDeclaration('const', [
          t.variableDeclarator(t.isIdentifier(param) ? handleIdent : t.cloneNode(param), useFormCall),
        ])
        enclosingFn.node.body.body.unshift(varDecl)

        if (t.isIdentifier(param)) {
          htmlAttrs.unshift(
            t.jsxAttribute(t.jsxIdentifier('bind'), t.jsxExpressionContainer(t.cloneNode(handleIdent))),
          )
        } else {
          // If destructured `({ email, submit }) => ...`, attach `onSubmit={submit}` if not present
          const hasOnSubmitAttr = htmlAttrs.some(
            (a) => t.isJSXAttribute(a) && t.isJSXIdentifier(a.name, { name: 'onSubmit' }),
          )
          const submitProp = param.properties.find(
            (p) => t.isObjectProperty(p) && getPropKeyName(p) === 'submit' && t.isIdentifier(p.value),
          )
          if (!hasOnSubmitAttr && submitProp) {
            htmlAttrs.unshift(
              t.jsxAttribute(
                t.jsxIdentifier('onSubmit'),
                t.jsxExpressionContainer(t.cloneNode(submitProp.value)),
              ),
            )
          }
          const hasNoValidate = htmlAttrs.some(
            (a) => t.isJSXAttribute(a) && t.isJSXIdentifier(a.name, { name: 'noValidate' }),
          )
          if (!hasNoValidate) {
            htmlAttrs.push(t.jsxAttribute(t.jsxIdentifier('noValidate'), null))
          }
        }

        const formChildren = t.isJSXFragment(bodyExpr)
          ? bodyExpr.children
          : t.isJSXElement(bodyExpr)
            ? [bodyExpr]
            : [t.jsxExpressionContainer(bodyExpr)]

        const nativeForm = t.jsxElement(
          t.jsxOpeningElement(t.jsxIdentifier('form'), htmlAttrs, false),
          t.jsxClosingElement(t.jsxIdentifier('form')),
          formChildren,
          false,
        )

        usedMacroFormComponent = true
        elPath.replaceWith(nativeForm)
        enclosingFn.scope.crawl()
      },
    })
  }

  // Step 2: Analyze every useForm(...) call bound to the module import (ignoring shadowed locals)
  const formContexts = []

  traverse(ast, {
    CallExpression(callPath) {
      const isSynthesized = Boolean(callPath.node.__pasoSynthesizedUseForm)
      if (!isSynthesized) {
        if (!useFormLocalName) return
        if (!t.isIdentifier(callPath.node.callee, { name: useFormLocalName })) return
        const binding = callPath.scope.getBinding(useFormLocalName)
        if (!binding || binding.kind !== 'module' || binding.path.parentPath !== macroImportPath) {
          return
        }
      }

      const declaratorPath = callPath.parentPath
      if (!declaratorPath.isVariableDeclarator()) return
      const idPath = declaratorPath.get('id')
      const fnScopePath = callPath.getFunctionParent()
      if (!fnScopePath) return

      // Support both `useForm(schema, opts?)` and `useForm({ schema, ...opts })`
      const args = callPath.node.arguments
      let schemaExpr = null
      let schemaPropNode = null
      let optsObj = null
      let optsSpreadExpr = null
      let hasResolverOpt = false
      let onSubmitExpr = null
      let onInvalidExpr = null
      let onInvalidPropNode = null
      let isPositionalSchema = false

      if (args.length >= 2) {
        isPositionalSchema = true
        schemaExpr = args[0]
        schemaPropNode = args[0]
        if (t.isObjectExpression(args[1])) {
          optsObj = args[1]
        } else if (args[1] && !t.isIdentifier(args[1], { name: 'undefined' })) {
          optsSpreadExpr = args[1]
        }
      } else if (args.length === 1) {
        if (t.isObjectExpression(args[0])) {
          optsObj = args[0]
        } else if (args[0] && !t.isIdentifier(args[0], { name: 'undefined' })) {
          // Could be 1-arg `useForm(schema)` OR plain RHF v8 `useForm(propsObj)`
          // Check later once we know whether macro features are used (or if it's a schema call like `z.object(...)`)
          schemaExpr = args[0]
          schemaPropNode = args[0]
          isPositionalSchema = true
        }
      }

      if (optsObj) {
        for (const prop of optsObj.properties) {
          if (!t.isObjectProperty(prop)) continue
          const keyName = getPropKeyName(prop)
          if (keyName === 'schema') {
            if (isPositionalSchema) {
              fail(
                'RHF_DUPLICATE_SCHEMA',
                'Passed schema both positionally and inside options object in useForm().',
                prop,
              )
            }
            schemaExpr = prop.value
            schemaPropNode = prop
          } else if (keyName === 'resolver') {
            hasResolverOpt = true
          } else if (keyName === 'onSubmit') {
            onSubmitExpr = prop.value
          } else if (keyName === 'onInvalid') {
            onInvalidExpr = prop.value
            onInvalidPropNode = prop
          }
        }
      }

      if (schemaExpr && hasResolverOpt) {
        fail(
          'RHF_SCHEMA_AND_RESOLVER',
          'Cannot pass both "schema" and "resolver" to useForm(); remove one of them.',
          schemaPropNode,
        )
      }
      if (onInvalidExpr && !onSubmitExpr) {
        fail(
          'RHF_ONINVALID_WITHOUT_ONSUBMIT',
          '"onInvalid" requires an "onSubmit" option in useForm().',
          onInvalidPropNode,
        )
      }

      // Helper to finalize `useForm(...)` call arguments once we know it uses macro features
      const rewriteUseFormArgs = () => {
        if (isPositionalSchema && schemaExpr) {
          const resolverFn = ensureStandardSchemaResolverImport()
          const nextProps = [
            t.objectProperty(
              t.identifier('resolver'),
              t.callExpression(t.identifier(resolverFn), [schemaExpr]),
            ),
          ]
          if (optsSpreadExpr) {
            nextProps.unshift(t.spreadElement(optsSpreadExpr))
          } else if (optsObj) {
            for (const prop of optsObj.properties) {
              if (
                t.isObjectProperty(prop) &&
                (getPropKeyName(prop) === 'onSubmit' || getPropKeyName(prop) === 'onInvalid')
              ) {
                continue
              }
              nextProps.push(prop)
            }
          }
          callPath.node.arguments = [t.objectExpression(nextProps)]
        } else if (optsObj && (schemaExpr || onSubmitExpr || onInvalidExpr)) {
          const nextProps = []
          for (const prop of optsObj.properties) {
            if (!t.isObjectProperty(prop)) {
              nextProps.push(prop)
              continue
            }
            const keyName = getPropKeyName(prop)
            if (keyName === 'schema') {
              const resolverFn = ensureStandardSchemaResolverImport()
              nextProps.push(
                t.objectProperty(
                  t.identifier('resolver'),
                  t.callExpression(t.identifier(resolverFn), [prop.value]),
                ),
              )
            } else if (keyName === 'onSubmit' || keyName === 'onInvalid') {
              continue
            } else {
              nextProps.push(prop)
            }
          }
          optsObj.properties = nextProps
        }
      }

      // Case A: Flat form handle `const f = useForm(...)`
      if (idPath.isIdentifier()) {
        const varName = idPath.node.name
        const varBinding = fnScopePath.scope.getBinding(varName)

        // Detect whether `f` actually uses any macro feature (so pure RHF v8 `const methods = useForm(props)` stays 100% untouched!)
        let detectedMacroUse = Boolean(
          (!isPositionalSchema && schemaExpr) ||
            args.length >= 2 ||
            onSubmitExpr ||
            onInvalidExpr ||
            isSynthesized,
        )

        if (!detectedMacroUse && varBinding) {
          for (const refPath of varBinding.referencePaths) {
            const p = refPath.parentPath
            // `<form bind={f}>` or `<FormProvider bind={f}>`
            if (
              p.isJSXExpressionContainer() &&
              p.parentPath.isJSXAttribute() &&
              t.isJSXIdentifier(p.parentPath.node.name, { name: 'bind' })
            ) {
              detectedMacroUse = true
              break
            }
            // `<f.priority as={...} />`
            if (p.isJSXMemberExpression()) {
              detectedMacroUse = true
              break
            }
            if (p.isMemberExpression() && p.node.object === refPath.node && !p.node.computed && t.isIdentifier(p.node.property)) {
              const prop = p.node.property.name
              if (
                prop === 'fields' ||
                prop === 'submit' ||
                prop === 'state' ||
                FORM_STATE_SHORTCUTS.has(prop) ||
                !RHF_RETURN_KEYS.has(prop)
              ) {
                detectedMacroUse = true
                break
              }
            }
          }
        }

        // Plain RHF v8 `const methods = useForm(...)` with zero macro usage -> leave untouched!
        if (!detectedMacroUse) {
          return
        }

        rewriteUseFormArgs()

        const ctx = {
          callPath,
          declaratorPath,
          declStatementPath: declaratorPath.parentPath,
          fnScopePath,
          fnScope: fnScopePath.scope,
          formId: varName,
          needsRawFormVar: false,
          fieldsRootId: null,
          fieldBindings: new Map(),
          submitId: null,
          submitPropNode: null,
          stateId: null,
          stateBindings: new Map(),
          methodBindings: new Map(),
          existingRHFKeys: new Map(),
          injectedRHFKeys: new Map(),
          hasRestDestructure: false,
          tempFormVarName: null,
          onSubmitExpr,
          onInvalidExpr,
          fieldArrays: new Map(),
          hoistedWatches: new Map(),
          hoistedFormStateVar: null,
          strippedLocalNames: new Set([varName]),
          keptProps: [],
          hasMacroUsage: true,
        }
        formContexts.push(ctx)
        return
      }

      // Case B: Destructured `const { ... } = useForm(...)`
      if (!idPath.isObjectPattern()) return

      const ctx = {
        callPath,
        declaratorPath,
        declStatementPath: declaratorPath.parentPath,
        fnScopePath,
        fnScope: fnScopePath.scope,
        formId: null,
        needsRawFormVar: false,
        fieldsRootId: null,
        fieldBindings: new Map(), // localName -> string[]
        submitId: null,
        submitPropNode: null,
        stateId: null,
        stateBindings: new Map(), // localName -> formStatePropName (for `state: { isSubmitting }` or flat `{ isSubmitting }`)
        methodBindings: new Map(), // localName -> rhfMethodName
        existingRHFKeys: new Map(), // rhfKey -> localName
        injectedRHFKeys: new Map(), // rhfKey -> generated localName
        hasRestDestructure: false,
        tempFormVarName: null,
        onSubmitExpr,
        onInvalidExpr,
        fieldArrays: new Map(),
        hoistedWatches: new Map(),
        hoistedFormStateVar: null,
        strippedLocalNames: new Set(),
        keptProps: [],
        hasMacroUsage: Boolean(
          (!isPositionalSchema && schemaExpr) ||
            args.length >= 2 ||
            onSubmitExpr ||
            onInvalidExpr ||
            isSynthesized,
        ),
      }

      const keptProps = []
      for (const prop of idPath.node.properties) {
        if (t.isRestElement(prop)) {
          ctx.hasRestDestructure = true
          keptProps.push(prop)
          continue
        }
        if (!t.isObjectProperty(prop)) {
          keptProps.push(prop)
          continue
        }
        const keyName = getPropKeyName(prop)
        if (keyName === 'fields') {
          ctx.hasMacroUsage = true
          if (t.isIdentifier(prop.value)) {
            ctx.fieldsRootId = prop.value.name
            ctx.strippedLocalNames.add(prop.value.name)
          } else if (t.isObjectPattern(prop.value)) {
            collectObjectPatternFields(prop.value, [], ctx.fieldBindings)
            for (const name of ctx.fieldBindings.keys()) {
              ctx.strippedLocalNames.add(name)
            }
          } else {
            fail('RHF_INVALID_FIELDS_BINDING', 'Unsupported binding for "fields".', prop.value)
          }
          continue
        }
        if (keyName === 'submit') {
          if (!t.isIdentifier(prop.value)) {
            fail('RHF_INVALID_SUBMIT_BINDING', '"submit" must be bound to an identifier.', prop.value)
          }
          ctx.hasMacroUsage = true
          ctx.submitId = prop.value.name
          ctx.submitPropNode = prop
          ctx.strippedLocalNames.add(prop.value.name)
          continue
        }
        if (keyName === 'state') {
          ctx.hasMacroUsage = true
          if (t.isIdentifier(prop.value)) {
            ctx.stateId = prop.value.name
            ctx.strippedLocalNames.add(prop.value.name)
          } else if (t.isObjectPattern(prop.value)) {
            for (const sp of prop.value.properties) {
              if (!t.isObjectProperty(sp) || !t.isIdentifier(sp.value)) {
                fail(
                  'RHF_INVALID_STATE_BINDING',
                  'Destructuring "state" only supports simple property identifiers (e.g. state: { isSubmitting }).',
                  sp,
                )
              }
              const sKey = getPropKeyName(sp)
              if (!sKey) {
                fail('RHF_INVALID_STATE_BINDING', 'Invalid property in "state" destructuring.', sp)
              }
              ctx.stateBindings.set(sp.value.name, sKey)
              ctx.strippedLocalNames.add(sp.value.name)
            }
          } else {
            fail('RHF_INVALID_STATE_BINDING', 'Unsupported binding for "state".', prop.value)
          }
          continue
        }
        if (keyName && FORM_STATE_SHORTCUTS.has(keyName) && t.isIdentifier(prop.value)) {
          ctx.hasMacroUsage = true
          ctx.stateBindings.set(prop.value.name, keyName)
          ctx.strippedLocalNames.add(prop.value.name)
          continue
        }
        if (keyName && !RHF_RETURN_KEYS.has(keyName)) {
          // Flat field destructuring: `const { email, priority } = useForm(schema, ...)`
          ctx.hasMacroUsage = true
          if (t.isIdentifier(prop.value)) {
            ctx.fieldBindings.set(prop.value.name, [keyName])
            ctx.strippedLocalNames.add(prop.value.name)
          } else if (t.isObjectPattern(prop.value)) {
            const subMap = new Map()
            collectObjectPatternFields(prop.value, [keyName], subMap)
            for (const [k, v] of subMap.entries()) {
              ctx.fieldBindings.set(k, v)
              ctx.strippedLocalNames.add(k)
            }
          } else {
            fail(
              'RHF_UNSUPPORTED_FIELD_PATTERN',
              `Unsupported destructuring pattern for field "${keyName}".`,
              prop.value,
            )
          }
          continue
        }
        if (t.isIdentifier(prop.value)) {
          if (['register', 'control', 'handleSubmit'].includes(keyName)) {
            ctx.existingRHFKeys.set(keyName, prop.value.name)
          }
          if (FIELD_FOR_NAME_METHODS.has(keyName)) {
            ctx.methodBindings.set(prop.value.name, keyName)
          }
        }
        keptProps.push(prop)
      }

      if (ctx.submitId && !ctx.onSubmitExpr) {
        fail(
          'RHF_SUBMIT_WITHOUT_ONSUBMIT',
          '"submit" requires an "onSubmit" option in useForm({ onSubmit: ... }).',
          ctx.submitPropNode,
        )
      }

      if (!ctx.hasMacroUsage) return

      rewriteUseFormArgs()
      ctx.keptProps = keptProps
      formContexts.push(ctx)
    },
  })

  // Anti-collision accessor for RHF keys (`register`, `control`, `handleSubmit`, etc.).
  // Always destructures into local hashed identifiers so React Hook Form v8's
  // per-render method references stay React Compiler safe.
  function requireRHF(ctx, key) {
    if (ctx.existingRHFKeys.has(key)) {
      return t.identifier(ctx.existingRHFKeys.get(key))
    }
    if ((ctx.hasRestDestructure || ctx.needsRawFormVar) && !ctx.tempFormVarName) {
      ctx.tempFormVarName = ctx.fnScope.generateUidIdentifier(ns('form')).name
    }
    if (!ctx.injectedRHFKeys.has(key)) {
      const uid = ctx.fnScope.generateUidIdentifier(ns(key))
      ctx.injectedRHFKeys.set(key, uid.name)
    }
    return t.identifier(ctx.injectedRHFKeys.get(key))
  }

  function requireRawFormVar(ctx) {
    ctx.needsRawFormVar = true
    if (!ctx.tempFormVarName) {
      ctx.tempFormVarName = ctx.fnScope.generateUidIdentifier(ns('form')).name
    }
    return t.identifier(ctx.tempFormVarName)
  }

  function ensureFieldArray(ctx, segments) {
    const key = segmentsToKey(segments)
    if (!ctx.fieldArrays.has(key)) {
      const uid = ctx.fnScope.generateUidIdentifier(
        ns(`arr_${key.replace(/[^a-zA-Z0-9_]/g, '_')}`),
      )
      requireRHF(ctx, 'control')
      ensureRhfValueImport('useFieldArray')
      ctx.fieldArrays.set(key, {
        varName: uid.name,
        pathExpr: segmentsToPathExpr(segments),
      })
    }
    return ctx.fieldArrays.get(key)
  }

  function resolveFieldExpr(
    node,
    ctx,
    rowBindings,
    { allowValueSegment = true, allowErrorSegment = true } = {},
  ) {
    if (t.isIdentifier(node)) {
      if (ctx.fieldBindings.has(node.name)) {
        return { segments: ctx.fieldBindings.get(node.name) }
      }
      if (rowBindings.has(node.name)) {
        const rb = rowBindings.get(node.name)
        return { segments: [...rb.arraySegments, rb.indexIdent], isRowRoot: true }
      }
      return null
    }
    if (t.isMemberExpression(node)) {
      if (node.computed) {
        const objIsFieldsRoot =
          (t.isIdentifier(node.object) && ctx.fieldsRootId && node.object.name === ctx.fieldsRootId) ||
          (ctx.formId &&
            t.isMemberExpression(node.object) &&
            !node.object.computed &&
            t.isIdentifier(node.object.object, { name: ctx.formId }) &&
            t.isIdentifier(node.object.property, { name: 'fields' }))
        const objIsFormId =
          ctx.formId && t.isIdentifier(node.object, { name: ctx.formId })
        const objResolved =
          !objIsFieldsRoot && !objIsFormId
            ? resolveFieldExpr(node.object, ctx, rowBindings, {
                allowValueSegment: true,
                allowErrorSegment: true,
              })
            : null
        if (objIsFieldsRoot || objIsFormId || objResolved) {
          if (t.isStringLiteral(node.property)) {
            const base = objIsFieldsRoot || objIsFormId ? [] : objResolved.segments
            return { segments: [...base, node.property.value] }
          }
          fail(
            'RHF_DYNAMIC_FIELD_PATH',
            'Dynamic computed field lookup cannot be compiled statically; use register(dynamicPath) directly.',
            node,
          )
        }
        return null
      }

      if (!t.isIdentifier(node.property)) return null
      const propName = node.property.name
      if (!allowValueSegment && propName === 'value') return null
      if (!allowErrorSegment && propName === 'error') return null

      // Row access: `row.field` (primitive), `row.name` (direct object subfield), NOT `row.key`/`row.remove`/`row.fields`/`row.value`/`row.error`
      if (t.isIdentifier(node.object) && rowBindings.has(node.object.name)) {
        const rb = rowBindings.get(node.object.name)
        if (propName === 'field') {
          return { segments: [...rb.arraySegments, rb.indexIdent] }
        }
        if (propName === 'key' || propName === 'remove' || propName === 'fields') {
          return null
        }
        if (propName === 'value' || propName === 'error') {
          return null
        }
        return { segments: [...rb.arraySegments, rb.indexIdent, propName] }
      }

      // `row.fields.<prop>` (explicit escape hatch for object rows)
      if (
        t.isMemberExpression(node.object) &&
        !node.object.computed &&
        t.isIdentifier(node.object.object) &&
        rowBindings.has(node.object.object.name) &&
        t.isIdentifier(node.object.property, { name: 'fields' })
      ) {
        const rb = rowBindings.get(node.object.object.name)
        return { segments: [...rb.arraySegments, rb.indexIdent, propName] }
      }

      // `f.fields.<prop>` on flat form handle
      if (
        ctx.formId &&
        t.isMemberExpression(node.object) &&
        !node.object.computed &&
        t.isIdentifier(node.object.object, { name: ctx.formId }) &&
        t.isIdentifier(node.object.property, { name: 'fields' })
      ) {
        return { segments: [propName] }
      }

      // `f.<prop>` on flat form handle (non-reserved keys)
      if (ctx.formId && t.isIdentifier(node.object, { name: ctx.formId })) {
        if (
          propName === 'fields' ||
          propName === 'submit' ||
          propName === 'state' ||
          RHF_RETURN_KEYS.has(propName) ||
          FORM_STATE_SHORTCUTS.has(propName)
        ) {
          return null
        }
        return { segments: [propName] }
      }

      // `fields.<prop>` when destructured
      if (t.isIdentifier(node.object) && ctx.fieldsRootId && node.object.name === ctx.fieldsRootId) {
        return { segments: [propName] }
      }

      const parentResolved = resolveFieldExpr(node.object, ctx, rowBindings, {
        allowValueSegment: true,
        allowErrorSegment: true,
      })
      if (parentResolved && !parentResolved.isRowRoot) {
        return { segments: [...parentResolved.segments, propName] }
      }
    }
    return null
  }

  function exprMentionsStrippedHandle(node, ctx, rowBindings) {
    let found = null
    const visit = (n) => {
      if (!n || typeof n !== 'object' || found) return
      if (t.isIdentifier(n)) {
        if (ctx.strippedLocalNames.has(n.name) || rowBindings.has(n.name)) {
          found = n.name
        }
        return
      }
      for (const k of t.VISITOR_KEYS[n.type] ?? []) {
        const child = n[k]
        if (Array.isArray(child)) child.forEach(visit)
        else visit(child)
      }
    }
    visit(node)
    return found
  }

  // Helper to build a `<Controller control={...} name={...} render={...} />` JSXElement for direct component binding
  function buildControllerWrapperEl(ctx, scope, pathExpr, targetComponentExpr, attrs, children) {
    const controllerTagName = ensureRhfValueImport('Controller')
    const controlId = requireRHF(ctx, 'control')

    let valuePropName = null
    const controllerAttrs = [
      t.jsxAttribute(t.jsxIdentifier('control'), t.jsxExpressionContainer(controlId)),
      t.jsxAttribute(
        t.jsxIdentifier('name'),
        t.isStringLiteral(pathExpr) ? pathExpr : t.jsxExpressionContainer(pathExpr),
      ),
    ]
    const passthroughAttrs = []

    for (const attr of attrs) {
      if (t.isJSXAttribute(attr) && t.isJSXIdentifier(attr.name)) {
        const name = attr.name.name
        if (name === 'valueProp') {
          if (t.isStringLiteral(attr.value)) {
            valuePropName = attr.value.value
          } else if (t.isJSXExpressionContainer(attr.value) && t.isStringLiteral(attr.value.expression)) {
            valuePropName = attr.value.expression.value
          } else {
            fail('RHF_DYNAMIC_VALUE_PROP', '"valueProp" must be a string literal.', attr)
          }
          continue
        }
        if (CONTROLLER_OPTION_PROPS.has(name)) {
          controllerAttrs.push(attr)
          continue
        }
      }
      passthroughAttrs.push(attr)
    }

    // Convert component expression (`PriorityPicker` or `UI.DatePicker`) into JSX tag name
    const exprToJsxName = (expr) => {
      if (t.isIdentifier(expr)) return t.jsxIdentifier(expr.name)
      if (t.isMemberExpression(expr) && !expr.computed && t.isIdentifier(expr.property)) {
        return t.jsxMemberExpression(exprToJsxName(expr.object), t.jsxIdentifier(expr.property.name))
      }
      fail(
        'RHF_INVALID_AS_COMPONENT',
        '"as={...}" must reference a component identifier or member expression.',
        expr,
      )
    }
    const compJsxName = exprToJsxName(targetComponentExpr)

    let renderParam
    const renderedAttrs = [...passthroughAttrs]
    if (valuePropName && valuePropName !== 'value') {
      const valIdent = scope.generateUidIdentifier(ns('cv'))
      const restIdent = scope.generateUidIdentifier(ns('cr'))
      renderParam = t.objectPattern([
        t.objectProperty(
          t.identifier('field'),
          t.objectPattern([
            t.objectProperty(t.identifier('value'), valIdent),
            t.restElement(restIdent),
          ]),
        ),
      ])
      renderedAttrs.push(
        t.jsxAttribute(t.jsxIdentifier(valuePropName), t.jsxExpressionContainer(valIdent)),
        t.jsxSpreadAttribute(restIdent),
      )
    } else {
      const fieldIdent = scope.generateUidIdentifier(ns('cf'))
      renderParam = t.objectPattern([t.objectProperty(t.identifier('field'), fieldIdent)])
      renderedAttrs.push(t.jsxSpreadAttribute(fieldIdent))
    }

    const selfClosing = !children || children.length === 0
    const innerEl = t.jsxElement(
      t.jsxOpeningElement(compJsxName, renderedAttrs, selfClosing),
      selfClosing ? null : t.jsxClosingElement(t.cloneNode(compJsxName)),
      selfClosing ? [] : children,
      selfClosing,
    )

    controllerAttrs.push(
      t.jsxAttribute(
        t.jsxIdentifier('render'),
        t.jsxExpressionContainer(t.arrowFunctionExpression([renderParam], innerEl)),
      ),
    )

    return t.jsxElement(
      t.jsxOpeningElement(t.jsxIdentifier(controllerTagName), controllerAttrs, true),
      null,
      [],
      true,
    )
  }

  // Step 3: Transform each form's function body
  for (const ctx of formContexts) {
    const rowBindings = new Map()

    // 3a. Dynamic list .map(...) and array methods (supports arbitrary nesting via RHF v8 <FieldArray>)
    const rowContexts = []

    function findOwningRowForDynamicSegments(segments) {
      let lastDyn = null
      for (const s of segments) {
        if (typeof s !== 'string') lastDyn = s
      }
      if (!lastDyn) return null
      for (const rc of rowContexts) {
        if (rc.indexIdent === lastDyn) return rc
      }
      return null
    }

    function ensureArrayBinding(segments, callPath) {
      const hasDynamic = segments.some((s) => typeof s !== 'string')
      if (!hasDynamic) {
        return ensureFieldArray(ctx, segments)
      }
      const ownerRow = findOwningRowForDynamicSegments(segments)
      if (!ownerRow) {
        fail(
          'RHF_UNSUPPORTED_NESTED_ARRAY',
          `Cannot bind dynamic field array "${segmentsToKey(segments)}" outside its parent row JSX.`,
          callPath.node,
        )
      }
      const key = segmentsToKey(segments)
      if (!ownerRow.nestedArrays.has(key)) {
        const lastSeg = segments[segments.length - 1]
        const label = typeof lastSeg === 'string' ? lastSeg : 'nested'
        const uid = ownerRow.cbPath.scope.generateUidIdentifier(
          ns(`arr_${label.replace(/[^a-zA-Z0-9_]/g, '_')}`),
        )
        requireRHF(ctx, 'control')
        ensureRhfValueImport('FieldArray')
        ownerRow.nestedArrays.set(key, {
          varName: uid.name,
          pathExpr: segmentsToPathExpr(segments),
        })
      }
      return ownerRow.nestedArrays.get(key)
    }

    ctx.fnScopePath.traverse({
      CallExpression(callPath) {
        const callee = callPath.node.callee
        if (!t.isMemberExpression(callee) || callee.computed || !t.isIdentifier(callee.property)) {
          return
        }
        const methodName = callee.property.name

        if (methodName === 'map') {
          const resolved = resolveFieldExpr(callee.object, ctx, rowBindings)
          if (!resolved || resolved.isRowRoot) return
          const cb = callPath.node.arguments[0]
          if (!t.isArrowFunctionExpression(cb) && !t.isFunctionExpression(cb)) {
            fail(
              'RHF_NON_INLINE_ARRAY_MAP',
              `"${segmentsToKey(resolved.segments)}.map(...)" requires an inline arrow/function callback so row field paths can be compiled statically.`,
              callPath.node,
            )
          }
          const rowParam = cb.params[0]
          if (!rowParam || !t.isIdentifier(rowParam)) {
            fail(
              'RHF_UNSUPPORTED_ROW_PARAM',
              `"${segmentsToKey(resolved.segments)}.map((row) => ...)" requires an identifier row parameter (do not destructure the row parameter).`,
              rowParam ?? cb,
            )
          }

          const arrInfo = ensureArrayBinding(resolved.segments, callPath)
          let indexParam = cb.params[1]
          if (!indexParam) {
            indexParam = callPath.scope.generateUidIdentifier(ns('i'))
            cb.params[1] = indexParam
          } else if (!t.isIdentifier(indexParam)) {
            fail(
              'RHF_UNSUPPORTED_INDEX_PARAM',
              'The second parameter of ".map((row, index) => ...)" must be an identifier.',
              indexParam,
            )
          }

          const cbPath = callPath.get('arguments.0')
          const rowCtx = {
            arraySegments: resolved.segments,
            indexIdent: indexParam,
            arrVarName: arrInfo.varName,
            cbPath,
            nestedArrays: new Map(),
          }
          rowBindings.set(rowParam.name, rowCtx)
          rowContexts.push(rowCtx)

          callPath.node.callee = t.memberExpression(
            t.memberExpression(t.identifier(arrInfo.varName), t.identifier('fields')),
            t.identifier('map'),
          )

          cbPath.traverse({
            MemberExpression(memPath) {
              if (
                !memPath.node.computed &&
                t.isIdentifier(memPath.node.object, { name: rowParam.name }) &&
                t.isIdentifier(memPath.node.property, { name: 'remove' })
              ) {
                if (
                  memPath.parentPath.isCallExpression() &&
                  memPath.parentPath.node.callee === memPath.node
                ) {
                  memPath.parentPath.replaceWith(
                    t.callExpression(
                      t.memberExpression(t.identifier(arrInfo.varName), t.identifier('remove')),
                      [t.cloneNode(indexParam)],
                    ),
                  )
                } else {
                  memPath.replaceWith(
                    t.arrowFunctionExpression(
                      [],
                      t.callExpression(
                        t.memberExpression(t.identifier(arrInfo.varName), t.identifier('remove')),
                        [t.cloneNode(indexParam)],
                      ),
                    ),
                  )
                }
              }
            },
          })
          return
        }

        if (ARRAY_METHODS.has(methodName)) {
          const resolved = resolveFieldExpr(callee.object, ctx, rowBindings)
          if (!resolved || resolved.isRowRoot) return
          const arrInfo = ensureArrayBinding(resolved.segments, callPath)
          callPath.node.callee = t.memberExpression(
            t.identifier(arrInfo.varName),
            t.identifier(methodName),
          )
        }
      },
    })

    // Wrap inner children of any parent row JSX that uses nested dynamic field arrays in RHF v8 <FieldArray>
    for (const rc of [...rowContexts].reverse()) {
      if (rc.nestedArrays.size === 0) continue
      const bodyNode = rc.cbPath.node.body
      let targetJsxEl = null
      if (t.isJSXElement(bodyNode)) {
        targetJsxEl = bodyNode
      } else if (t.isBlockStatement(bodyNode)) {
        const ret = bodyNode.body.find((stmt) => t.isReturnStatement(stmt))
        if (ret && t.isJSXElement(ret.argument)) {
          targetJsxEl = ret.argument
        }
      }
      if (!targetJsxEl) {
        fail(
          'RHF_NESTED_ARRAY_ROW_JSX',
          'A row containing a nested dynamic array must return a JSX element so <FieldArray> can wrap its children while preserving the row key.',
          rc.cbPath.node,
        )
      }

      const controlId = requireRHF(ctx, 'control')
      const fieldArrayTagName = ensureRhfValueImport('FieldArray')
      let wrappedChildren = targetJsxEl.children
      for (const nested of [...rc.nestedArrays.values()].reverse()) {
        const fragment = t.jsxFragment(
          t.jsxOpeningFragment(),
          t.jsxClosingFragment(),
          wrappedChildren,
        )
        const faEl = t.jsxElement(
          t.jsxOpeningElement(
            t.jsxIdentifier(fieldArrayTagName),
            [
              t.jsxAttribute(t.jsxIdentifier('control'), t.jsxExpressionContainer(controlId)),
              t.jsxAttribute(
                t.jsxIdentifier('name'),
                t.isStringLiteral(nested.pathExpr)
                  ? nested.pathExpr
                  : t.jsxExpressionContainer(nested.pathExpr),
              ),
              t.jsxAttribute(
                t.jsxIdentifier('render'),
                t.jsxExpressionContainer(
                  t.arrowFunctionExpression([t.identifier(nested.varName)], fragment),
                ),
              ),
            ],
            true,
          ),
          null,
          [],
          true,
        )
        wrappedChildren = [faEl]
      }
      targetJsxEl.children = wrappedChildren
    }

    // 3b. Transform JSX element bindings:
    // - `<f.priority as={PriorityPicker} ... />` -> `<Controller ... />`
    // - `<form bind={f}>` -> `<form onSubmit={handleSubmit(onSubmit)} noValidate>`
    // - `<FormProvider bind={f}>` -> `<FormProvider {..._form}>`
    // - `<Controller field/bind={...} as={Comp} />` -> `<Controller ... render={...} />`
    // - `<CustomComp bind={f.x} />` -> `<Controller ... render={({ field }) => <CustomComp {...field} />} />`
    // - `<input/select/textarea field/bind={...} />` -> `{...register(...)}`
    // - `<ErrorMessage field/bind={...} />` / `<Controller field/bind={...} render={...} />`
    // - `<CustomWidget field={...} />` -> `field={{ control, name }}` (for useController(field))
    ctx.fnScopePath.traverse({
      JSXElement(elPath) {
        const opening = elPath.node.openingElement
        const tagNameNode = opening.name

        // 1) `<f.priority as={PriorityPicker} />` or `<row.priority as={PriorityPicker} />`
        if (t.isJSXMemberExpression(tagNameNode)) {
          const memberExpr = jsxMemberToExpr(tagNameNode)
          const resolved = memberExpr && resolveFieldExpr(memberExpr, ctx, rowBindings)
          if (!resolved) return

          const asAttrIdx = opening.attributes.findIndex(
            (a) => t.isJSXAttribute(a) && t.isJSXIdentifier(a.name, { name: 'as' }),
          )
          if (asAttrIdx === -1) {
            fail(
              'RHF_FIELD_ELEMENT_MISSING_AS',
              `"<${segmentsToKey(resolved.segments)} />" requires an "as={Component}" prop.`,
              opening,
            )
          }
          const asAttr = opening.attributes[asAttrIdx]
          if (!t.isJSXExpressionContainer(asAttr.value)) {
            fail(
              'RHF_INVALID_AS_COMPONENT',
              '"as={...}" must be a JSX expression referencing a component.',
              asAttr,
            )
          }
          const remainingAttrs = opening.attributes.filter((_, i) => i !== asAttrIdx)
          const controllerEl = buildControllerWrapperEl(
            ctx,
            elPath.scope,
            segmentsToPathExpr(resolved.segments),
            asAttr.value.expression,
            remainingAttrs,
            elPath.node.children,
          )
          elPath.replaceWith(controllerEl)
          return
        }

        if (!t.isJSXIdentifier(tagNameNode)) return
        const tagName = tagNameNode.name

        // 2) `<form bind={f}>`
        if (tagName === 'form' && ctx.formId) {
          const bindIdx = opening.attributes.findIndex(
            (a) =>
              t.isJSXAttribute(a) &&
              t.isJSXIdentifier(a.name, { name: 'bind' }) &&
              t.isJSXExpressionContainer(a.value) &&
              t.isIdentifier(a.value.expression, { name: ctx.formId }),
          )
          if (bindIdx !== -1) {
            opening.attributes.splice(bindIdx, 1)
            const onSubmitAttrIdx = opening.attributes.findIndex(
              (a) => t.isJSXAttribute(a) && t.isJSXIdentifier(a.name, { name: 'onSubmit' }),
            )
            const handleSubmitId = requireRHF(ctx, 'handleSubmit')
            if (onSubmitAttrIdx !== -1) {
              const existingOnSubmit = opening.attributes[onSubmitAttrIdx]
              if (t.isJSXExpressionContainer(existingOnSubmit.value)) {
                const args = [existingOnSubmit.value.expression]
                if (ctx.onInvalidExpr) args.push(t.cloneNode(ctx.onInvalidExpr))
                existingOnSubmit.value = t.jsxExpressionContainer(
                  t.callExpression(handleSubmitId, args),
                )
              }
            } else {
              if (!ctx.onSubmitExpr) {
                fail(
                  'RHF_FORM_BIND_WITHOUT_ONSUBMIT',
                  '"<form bind={f}>" requires either an "onSubmit" option on useForm() or an "onSubmit" prop on <form>.',
                  opening,
                )
              }
              const args = [t.cloneNode(ctx.onSubmitExpr)]
              if (ctx.onInvalidExpr) args.push(t.cloneNode(ctx.onInvalidExpr))
              opening.attributes.unshift(
                t.jsxAttribute(
                  t.jsxIdentifier('onSubmit'),
                  t.jsxExpressionContainer(t.callExpression(handleSubmitId, args)),
                ),
              )
            }
            const hasNoValidate = opening.attributes.some(
              (a) => t.isJSXAttribute(a) && t.isJSXIdentifier(a.name, { name: 'noValidate' }),
            )
            if (!hasNoValidate) {
              opening.attributes.push(t.jsxAttribute(t.jsxIdentifier('noValidate'), null))
            }
            return
          }
        }

        // 3) `<FormProvider bind={f}>`
        if (
          ctx.formId &&
          ((formProviderLocalName && tagName === formProviderLocalName) || tagName === 'FormProvider')
        ) {
          const bindIdx = opening.attributes.findIndex(
            (a) =>
              t.isJSXAttribute(a) &&
              t.isJSXIdentifier(a.name, { name: 'bind' }) &&
              t.isJSXExpressionContainer(a.value) &&
              t.isIdentifier(a.value.expression, { name: ctx.formId }),
          )
          if (bindIdx !== -1) {
            const rawFormVar = requireRawFormVar(ctx)
            opening.attributes.splice(bindIdx, 1, t.jsxSpreadAttribute(rawFormVar))
            return
          }
        }

        // 4) Find `bind={...}` or `field={...}` attribute
        const attrIndex = opening.attributes.findIndex(
          (a) =>
            t.isJSXAttribute(a) &&
            (t.isJSXIdentifier(a.name, { name: 'bind' }) ||
              t.isJSXIdentifier(a.name, { name: 'field' })),
        )
        if (attrIndex === -1) return

        const attr = opening.attributes[attrIndex]
        const attrKind = attr.name.name // 'bind' | 'field'
        if (!t.isJSXExpressionContainer(attr.value)) return
        const expr = attr.value.expression
        const resolved = resolveFieldExpr(expr, ctx, rowBindings, {
          allowValueSegment: true,
          allowErrorSegment: true,
        })

        if (!resolved) {
          const leaked = exprMentionsStrippedHandle(expr, ctx, rowBindings)
          if (leaked) {
            fail(
              'RHF_DYNAMIC_FIELD_HANDLE',
              `"${attrKind}={...}" must be a static field handle (found dynamic expression referencing "${leaked}"). Render two separate elements conditionally instead.`,
              attr,
            )
          }
          return
        }

        const pathExpr = segmentsToPathExpr(resolved.segments)

        // Catch invalid native HTML elements like `<div field={email} />` or `<div bind={f.email} />`
        if (isLowercaseHtmlTag(tagName) && !NATIVE_FIELD_TAGS.has(tagName)) {
          fail(
            'RHF_INVALID_NATIVE_ELEMENT',
            `"${attrKind}={...}" is only valid on <input>, <select>, <textarea>, or custom components — not <${tagName}>.`,
            opening,
          )
        }

        // 5) Native `<input>`, `<select>`, `<textarea>`
        if (NATIVE_FIELD_TAGS.has(tagName)) {
          const registerName = ctx.existingRHFKeys.get('register') ?? 'register'
          for (const a of opening.attributes) {
            if (
              t.isJSXSpreadAttribute(a) &&
              t.isCallExpression(a.argument) &&
              t.isIdentifier(a.argument.callee, { name: registerName })
            ) {
              fail(
                'RHF_DUPLICATE_REGISTER',
                `Do not combine "${attrKind}={...}" and "{...register(...)}" on the same element.`,
                a,
              )
            }
          }

          const registerOpts = []
          let inputType = null
          const nextAttrs = []

          for (let i = 0; i < opening.attributes.length; i++) {
            const a = opening.attributes[i]
            if (i === attrIndex) continue
            if (t.isJSXAttribute(a) && t.isJSXIdentifier(a.name)) {
              const attrName = a.name.name
              if (attrName === 'type' && t.isStringLiteral(a.value)) {
                inputType = a.value.value
                nextAttrs.push(a)
                continue
              }
              if (attrName === 'shouldUnregister') {
                const val =
                  a.value === null
                    ? t.booleanLiteral(true)
                    : t.isJSXExpressionContainer(a.value)
                      ? a.value.expression
                      : t.booleanLiteral(true)
                registerOpts.push(t.objectProperty(t.identifier('shouldUnregister'), val))
                continue
              }
              if (attrName === 'deps' && t.isJSXExpressionContainer(a.value)) {
                const depsExpr = a.value.expression
                if (t.isArrayExpression(depsExpr)) {
                  const mapped = depsExpr.elements.map((el) => {
                    const r = el && resolveFieldExpr(el, ctx, rowBindings)
                    return r ? segmentsToPathExpr(r.segments) : el
                  })
                  registerOpts.push(
                    t.objectProperty(t.identifier('deps'), t.arrayExpression(mapped)),
                  )
                } else {
                  const r = resolveFieldExpr(depsExpr, ctx, rowBindings)
                  registerOpts.push(
                    t.objectProperty(
                      t.identifier('deps'),
                      r ? segmentsToPathExpr(r.segments) : depsExpr,
                    ),
                  )
                }
                continue
              }
            }
            nextAttrs.push(a)
          }

          if (inputType === 'number' || inputType === 'range') {
            registerOpts.push(
              t.objectProperty(t.identifier('valueAsNumber'), t.booleanLiteral(true)),
            )
          } else if (inputType === 'date') {
            registerOpts.push(
              t.objectProperty(t.identifier('valueAsDate'), t.booleanLiteral(true)),
            )
          }

          const registerId = requireRHF(ctx, 'register')
          const args = registerOpts.length
            ? [pathExpr, t.objectExpression(registerOpts)]
            : [pathExpr]
          nextAttrs.push(t.jsxSpreadAttribute(t.callExpression(registerId, args)))
          opening.attributes = nextAttrs
          return
        }

        // 6) `<ErrorMessage field/bind={...} />`
        if ((errorMessageLocalName && tagName === errorMessageLocalName) || tagName === 'ErrorMessage') {
          const controlId = requireRHF(ctx, 'control')
          opening.attributes.splice(
            attrIndex,
            1,
            t.jsxAttribute(t.jsxIdentifier('control'), t.jsxExpressionContainer(controlId)),
            t.jsxAttribute(
              t.jsxIdentifier('name'),
              t.isStringLiteral(pathExpr) ? pathExpr : t.jsxExpressionContainer(pathExpr),
            ),
          )
          return
        }

        // 7) `<Controller field/bind={...} ... />` (with either `render={...}` OR `as={Comp}`)
        if ((controllerLocalName && tagName === controllerLocalName) || tagName === 'Controller') {
          const asAttrIdx = opening.attributes.findIndex(
            (a) => t.isJSXAttribute(a) && t.isJSXIdentifier(a.name, { name: 'as' }),
          )
          if (asAttrIdx !== -1) {
            const asAttr = opening.attributes[asAttrIdx]
            if (!t.isJSXExpressionContainer(asAttr.value)) {
              fail(
                'RHF_INVALID_AS_COMPONENT',
                '"as={...}" must be a JSX expression referencing a component.',
                asAttr,
              )
            }
            const remainingAttrs = opening.attributes.filter(
              (_, i) => i !== attrIndex && i !== asAttrIdx,
            )
            const controllerEl = buildControllerWrapperEl(
              ctx,
              elPath.scope,
              pathExpr,
              asAttr.value.expression,
              remainingAttrs,
              elPath.node.children,
            )
            elPath.replaceWith(controllerEl)
            return
          }
          const controlId = requireRHF(ctx, 'control')
          opening.attributes.splice(
            attrIndex,
            1,
            t.jsxAttribute(t.jsxIdentifier('control'), t.jsxExpressionContainer(controlId)),
            t.jsxAttribute(
              t.jsxIdentifier('name'),
              t.isStringLiteral(pathExpr) ? pathExpr : t.jsxExpressionContainer(pathExpr),
            ),
          )
          return
        }

        // 8) `<PriorityPicker bind={f.priority} />` -> auto-wrap in `<Controller>`!
        if (attrKind === 'bind') {
          const remainingAttrs = opening.attributes.filter((_, i) => i !== attrIndex)
          const controllerEl = buildControllerWrapperEl(
            ctx,
            elPath.scope,
            pathExpr,
            t.identifier(tagName),
            remainingAttrs,
            elPath.node.children,
          )
          elPath.replaceWith(controllerEl)
          return
        }

        // 9) `<CustomWidget field={checkIn} />` -> pass `{ control, name }` for consumer `useController(field)`
        const controlId = requireRHF(ctx, 'control')
        attr.value = t.jsxExpressionContainer(
          t.objectExpression([
            t.objectProperty(
              t.identifier('control'),
              controlId,
              false,
              t.isIdentifier(controlId) && controlId.name === 'control',
            ),
            t.objectProperty(t.identifier('name'), pathExpr),
          ]),
        )
      },
    })

    // 3c. Transform `submit`, `f.submit`, field-for-name method calls (`setError(email, ...)` and `f.setError(f.email, ...)`)
    //     and raw RHF method/property accesses on `f` (`f.reset(...)`, `f.control`, etc.)
    ctx.fnScopePath.traverse({
      Identifier(idPath) {
        if (!ctx.submitId || idPath.node.name !== ctx.submitId) return
        if (!idPath.isReferencedIdentifier()) return
        if (idPath.parentPath.isObjectProperty() && idPath.parentPath.node.key === idPath.node) return

        const handleSubmitId = requireRHF(ctx, 'handleSubmit')
        const args = []
        if (ctx.onSubmitExpr) args.push(t.cloneNode(ctx.onSubmitExpr))
        if (ctx.onInvalidExpr) args.push(t.cloneNode(ctx.onInvalidExpr))
        idPath.replaceWith(t.callExpression(handleSubmitId, args))
      },
      CallExpression(callPath) {
        let methodName = null
        let isFormMemberCall = false
        if (t.isIdentifier(callPath.node.callee) && ctx.methodBindings.has(callPath.node.callee.name)) {
          methodName = ctx.methodBindings.get(callPath.node.callee.name)
        } else if (
          ctx.formId &&
          t.isMemberExpression(callPath.node.callee) &&
          !callPath.node.callee.computed &&
          t.isIdentifier(callPath.node.callee.object, { name: ctx.formId }) &&
          t.isIdentifier(callPath.node.callee.property) &&
          FIELD_FOR_NAME_METHODS.has(callPath.node.callee.property.name)
        ) {
          methodName = callPath.node.callee.property.name
          isFormMemberCall = true
        }
        if (!methodName) return

        const firstArg = callPath.node.arguments[0]
        if (firstArg) {
          if (t.isArrayExpression(firstArg)) {
            firstArg.elements = firstArg.elements.map((el) => {
              const r = el && resolveFieldExpr(el, ctx, rowBindings)
              return r ? segmentsToPathExpr(r.segments) : el
            })
          } else {
            const resolved = resolveFieldExpr(firstArg, ctx, rowBindings)
            if (resolved) {
              callPath.node.arguments[0] = segmentsToPathExpr(resolved.segments)
            }
          }
        }
        if (isFormMemberCall) {
          callPath.node.callee = requireRHF(ctx, methodName)
        }
      },
      MemberExpression(memPath) {
        if (!ctx.formId) return
        if (memPath.node.computed) return
        if (!t.isIdentifier(memPath.node.object, { name: ctx.formId })) return
        if (!t.isIdentifier(memPath.node.property)) return
        const propName = memPath.node.property.name
        if (propName === 'submit') {
          if (!ctx.onSubmitExpr) {
            fail(
              'RHF_SUBMIT_WITHOUT_ONSUBMIT',
              `"${ctx.formId}.submit" requires an "onSubmit" option in useForm().`,
              memPath.node,
            )
          }
          const handleSubmitId = requireRHF(ctx, 'handleSubmit')
          const args = [t.cloneNode(ctx.onSubmitExpr)]
          if (ctx.onInvalidExpr) args.push(t.cloneNode(ctx.onInvalidExpr))
          memPath.replaceWith(t.callExpression(handleSubmitId, args))
          return
        }
        if (RHF_RETURN_KEYS.has(propName)) {
          memPath.replaceWith(requireRHF(ctx, propName))
        }
      },
    })

    // 3d-err. Transform `<field>.error` reads into RHF v8 `<ErrorMessage>` or `<FormState>` (or hoisted `useFormState`)
    const matchErrorAccess = (memPath) => {
      if (!memPath.isMemberExpression()) return null
      if (memPath.node.computed || !t.isIdentifier(memPath.node.property, { name: 'error' })) {
        return null
      }
      if (
        memPath.parentPath.isMemberExpression() &&
        memPath.parentPath.node.object === memPath.node &&
        !memPath.parentPath.node.computed &&
        t.isIdentifier(memPath.parentPath.node.property, { name: 'error' })
      ) {
        return null
      }
      return resolveFieldExpr(memPath.node.object, ctx, rowBindings, {
        allowValueSegment: true,
        allowErrorSegment: true,
      })
    }

    ctx.fnScopePath.traverse({
      JSXElement(elPath) {
        const errorReads = []
        const seenKeys = new Map()
        const attrPaths = elPath.get('openingElement.attributes')

        for (const attrPath of attrPaths) {
          attrPath.traverse({
            Function(fnPath) {
              fnPath.skip()
            },
            MemberExpression(memPath) {
              const resolved = matchErrorAccess(memPath)
              if (!resolved) return
              const key = segmentsToKey(resolved.segments)
              if (!seenKeys.has(key)) seenKeys.set(key, resolved.segments)
              errorReads.push({ memPath, segments: resolved.segments })
            },
          })
        }

        if (errorReads.length === 0) return

        // Also absorb any `.error` reads inside the element's children (outside nested functions)
        for (const childPath of elPath.get('children')) {
          childPath.traverse({
            Function(fnPath) {
              fnPath.skip()
            },
            MemberExpression(memPath) {
              const resolved = matchErrorAccess(memPath)
              if (!resolved) return
              const key = segmentsToKey(resolved.segments)
              if (!seenKeys.has(key)) seenKeys.set(key, resolved.segments)
              errorReads.push({ memPath, segments: resolved.segments })
            },
          })
        }

        const errorsIdent = elPath.scope.generateUidIdentifier(ns('errors'))
        for (const read of errorReads) {
          read.memPath.replaceWith(buildErrorMessageAccess(errorsIdent, read.segments))
        }

        const controlId = requireRHF(ctx, 'control')
        const formStateTagName = ensureRhfValueImport('FormState')
        const entries = [...seenKeys.values()]
        const nameAttrVal =
          entries.length === 1
            ? (() => {
                const pe = segmentsToPathExpr(entries[0])
                return t.isStringLiteral(pe) ? pe : t.jsxExpressionContainer(pe)
              })()
            : t.jsxExpressionContainer(t.arrayExpression(entries.map((s) => segmentsToPathExpr(s))))

        const renderParam = t.objectPattern([t.objectProperty(t.identifier('errors'), errorsIdent)])
        const fsEl = t.jsxElement(
          t.jsxOpeningElement(
            t.jsxIdentifier(formStateTagName),
            [
              t.jsxAttribute(t.jsxIdentifier('control'), t.jsxExpressionContainer(controlId)),
              t.jsxAttribute(t.jsxIdentifier('name'), nameAttrVal),
              t.jsxAttribute(
                t.jsxIdentifier('render'),
                t.jsxExpressionContainer(
                  t.arrowFunctionExpression([renderParam], t.cloneNode(elPath.node)),
                ),
              ),
            ],
            true,
          ),
          null,
          [],
          true,
        )
        elPath.replaceWith(fsEl)
        elPath.skip()
      },
      JSXExpressionContainer(containerPath) {
        if (containerPath.parentPath.isJSXAttribute()) return
        const exprPath = containerPath.get('expression')

        // Fast path 1: `{f.email.error}` -> `<ErrorMessage control={_control} name="email" />`
        if (exprPath.isMemberExpression()) {
          const resolved = matchErrorAccess(exprPath)
          if (resolved) {
            const controlId = requireRHF(ctx, 'control')
            const errTagName = ensureRhfValueImport('ErrorMessage')
            const pathExpr = segmentsToPathExpr(resolved.segments)
            containerPath.replaceWith(
              t.jsxElement(
                t.jsxOpeningElement(
                  t.jsxIdentifier(errTagName),
                  [
                    t.jsxAttribute(t.jsxIdentifier('control'), t.jsxExpressionContainer(controlId)),
                    t.jsxAttribute(
                      t.jsxIdentifier('name'),
                      t.isStringLiteral(pathExpr) ? pathExpr : t.jsxExpressionContainer(pathExpr),
                    ),
                  ],
                  true,
                ),
                null,
                [],
                true,
              ),
            )
            containerPath.skip()
            return
          }
        }

        // Fast path 2: `{f.email.error && <p>{f.email.error}</p>}` ->
        // `<ErrorMessage control={_control} name="email" render={({ message: _err }) => <p>{_err}</p>} />`
        if (exprPath.isLogicalExpression({ operator: '&&' })) {
          const leftPath = exprPath.get('left')
          const resolvedLeft = leftPath.isMemberExpression() ? matchErrorAccess(leftPath) : null
          if (resolvedLeft) {
            const targetKey = segmentsToKey(resolvedLeft.segments)
            const rightPath = exprPath.get('right')
            const matchingRights = []
            let hasOtherErrorRead = false

            rightPath.traverse({
              Function(fnPath) {
                fnPath.skip()
              },
              MemberExpression(memPath) {
                const r = matchErrorAccess(memPath)
                if (!r) return
                if (segmentsToKey(r.segments) === targetKey) {
                  matchingRights.push(memPath)
                } else {
                  hasOtherErrorRead = true
                }
              },
            })

            if (!hasOtherErrorRead) {
              const msgIdent = containerPath.scope.generateUidIdentifier(ns('err'))
              for (const mp of matchingRights) {
                mp.replaceWith(t.cloneNode(msgIdent))
              }
              const controlId = requireRHF(ctx, 'control')
              const errTagName = ensureRhfValueImport('ErrorMessage')
              const pathExpr = segmentsToPathExpr(resolvedLeft.segments)
              const renderParam = t.objectPattern([
                t.objectProperty(t.identifier('message'), msgIdent),
              ])
              containerPath.replaceWith(
                t.jsxElement(
                  t.jsxOpeningElement(
                    t.jsxIdentifier(errTagName),
                    [
                      t.jsxAttribute(t.jsxIdentifier('control'), t.jsxExpressionContainer(controlId)),
                      t.jsxAttribute(
                        t.jsxIdentifier('name'),
                        t.isStringLiteral(pathExpr) ? pathExpr : t.jsxExpressionContainer(pathExpr),
                      ),
                      t.jsxAttribute(
                        t.jsxIdentifier('render'),
                        t.jsxExpressionContainer(
                          t.arrowFunctionExpression([renderParam], rightPath.node),
                        ),
                      ),
                    ],
                    true,
                  ),
                  null,
                  [],
                  true,
                ),
              )
              containerPath.skip()
              return
            }
          }
        }

        // General path: `{f.email.error ? ... : <small>ok</small>}` or multi-field `{f.a.error || f.b.error}`
        const errorReads = []
        const seenKeys = new Map()
        containerPath.traverse({
          JSXElement(nestedEl) {
            nestedEl.skip()
          },
          JSXFragment(nestedFrag) {
            nestedFrag.skip()
          },
          JSXExpressionContainer(nestedC) {
            if (nestedC !== containerPath) nestedC.skip()
          },
          MemberExpression(memPath) {
            let cur = memPath.parentPath
            while (cur && cur !== containerPath) {
              if (cur.isFunction()) return
              cur = cur.parentPath
            }
            const resolved = matchErrorAccess(memPath)
            if (!resolved) return
            const key = segmentsToKey(resolved.segments)
            if (!seenKeys.has(key)) seenKeys.set(key, resolved.segments)
            errorReads.push({ memPath, segments: resolved.segments })
          },
        })

        if (errorReads.length === 0) return

        const errorsIdent = containerPath.scope.generateUidIdentifier(ns('errors'))
        for (const read of errorReads) {
          read.memPath.replaceWith(buildErrorMessageAccess(errorsIdent, read.segments))
        }

        const controlId = requireRHF(ctx, 'control')
        const formStateTagName = ensureRhfValueImport('FormState')
        const entries = [...seenKeys.values()]
        const nameAttrVal =
          entries.length === 1
            ? (() => {
                const pe = segmentsToPathExpr(entries[0])
                return t.isStringLiteral(pe) ? pe : t.jsxExpressionContainer(pe)
              })()
            : t.jsxExpressionContainer(t.arrayExpression(entries.map((s) => segmentsToPathExpr(s))))
        const renderParam = t.objectPattern([t.objectProperty(t.identifier('errors'), errorsIdent)])

        containerPath.replaceWith(
          t.jsxElement(
            t.jsxOpeningElement(
              t.jsxIdentifier(formStateTagName),
              [
                t.jsxAttribute(t.jsxIdentifier('control'), t.jsxExpressionContainer(controlId)),
                t.jsxAttribute(t.jsxIdentifier('name'), nameAttrVal),
                t.jsxAttribute(
                  t.jsxIdentifier('render'),
                  t.jsxExpressionContainer(
                    t.arrowFunctionExpression([renderParam], containerPath.node.expression),
                  ),
                ),
              ],
              true,
            ),
            null,
            [],
            true,
          ),
        )
        containerPath.skip()
      },
    })

    // Non-JSX `<field>.error` reads
    ctx.fnScopePath.traverse({
      MemberExpression(memPath) {
        const resolved = matchErrorAccess(memPath)
        if (!resolved) return
        let cur = memPath.parentPath
        while (cur && cur !== ctx.fnScopePath) {
          if (
            cur.isFunction() ||
            cur.isIfStatement() ||
            cur.isSwitchStatement() ||
            cur.isForStatement() ||
            cur.isWhileStatement()
          ) {
            fail(
              'RHF_ERROR_IN_CALLBACK_OR_BRANCH',
              `Cannot read "${segmentsToKey(resolved.segments)}.error" inside a nested function or conditional. Use getFieldState() or formState.errors instead.`,
              memPath.node,
            )
          }
          cur = cur.parentPath
        }

        if (!ctx.hoistedFormStateVar) {
          requireRHF(ctx, 'control')
          ensureRhfValueImport('useFormState')
          ctx.hoistedFormStateVar = ctx.fnScope.generateUidIdentifier(ns('formState')).name
        }
        memPath.replaceWith(
          buildErrorMessageAccess(
            t.memberExpression(t.identifier(ctx.hoistedFormStateVar), t.identifier('errors')),
            resolved.segments,
          ),
        )
      },
    })

    // 3d. Transform `<field>.value` reads into RHF v8 `<Watch>` (in JSX attrs & children) or `useWatch` (top-level)
    ctx.fnScopePath.traverse({
      JSXElement(elPath) {
        const watchReads = []
        const seenKeys = new Map()
        const attrPaths = elPath.get('openingElement.attributes')

        for (const attrPath of attrPaths) {
          attrPath.traverse({
            Function(fnPath) {
              fnPath.skip()
            },
            MemberExpression(memPath) {
              if (memPath.node.computed || !t.isIdentifier(memPath.node.property, { name: 'value' })) {
                return
              }
              if (
                memPath.parentPath.isMemberExpression() &&
                memPath.parentPath.node.object === memPath.node &&
                !memPath.parentPath.node.computed &&
                t.isIdentifier(memPath.parentPath.node.property, { name: 'value' })
              ) {
                return
              }
              const resolved = resolveFieldExpr(memPath.node.object, ctx, rowBindings, {
                allowValueSegment: true,
              })
              if (!resolved) return
              const key = segmentsToKey(resolved.segments)
              if (!seenKeys.has(key)) {
                const short = resolved.segments[resolved.segments.length - 1]
                const paramIdent = elPath.scope.generateUidIdentifier(
                  ns(`w_${typeof short === 'string' ? short : seenKeys.size}`),
                )
                seenKeys.set(key, { segments: resolved.segments, paramName: paramIdent.name })
              }
              watchReads.push({ memPath, key })
            },
          })
        }

        if (watchReads.length === 0) return

        // Absorb any `.value` reads in the element's children (outside nested functions)
        for (const childPath of elPath.get('children')) {
          childPath.traverse({
            Function(fnPath) {
              fnPath.skip()
            },
            MemberExpression(memPath) {
              if (memPath.node.computed || !t.isIdentifier(memPath.node.property, { name: 'value' })) {
                return
              }
              if (
                memPath.parentPath.isMemberExpression() &&
                memPath.parentPath.node.object === memPath.node &&
                !memPath.parentPath.node.computed &&
                t.isIdentifier(memPath.parentPath.node.property, { name: 'value' })
              ) {
                return
              }
              const resolved = resolveFieldExpr(memPath.node.object, ctx, rowBindings, {
                allowValueSegment: true,
              })
              if (!resolved) return
              const key = segmentsToKey(resolved.segments)
              if (!seenKeys.has(key)) {
                const short = resolved.segments[resolved.segments.length - 1]
                const paramIdent = elPath.scope.generateUidIdentifier(
                  ns(`w_${typeof short === 'string' ? short : seenKeys.size}`),
                )
                seenKeys.set(key, { segments: resolved.segments, paramName: paramIdent.name })
              }
              watchReads.push({ memPath, key })
            },
          })
        }

        const entries = [...seenKeys.values()]
        for (const read of watchReads) {
          const info = seenKeys.get(read.key)
          read.memPath.replaceWith(t.identifier(info.paramName))
        }

        const controlId = requireRHF(ctx, 'control')
        const watchTagName = ensureRhfValueImport('Watch')

        let nameAttrValue
        let renderParam
        if (entries.length === 1) {
          const pathExpr = segmentsToPathExpr(entries[0].segments)
          nameAttrValue = t.isStringLiteral(pathExpr)
            ? pathExpr
            : t.jsxExpressionContainer(pathExpr)
          renderParam = t.identifier(entries[0].paramName)
        } else {
          nameAttrValue = t.jsxExpressionContainer(
            t.arrayExpression(entries.map((e) => segmentsToPathExpr(e.segments))),
          )
          renderParam = t.arrayPattern(entries.map((e) => t.identifier(e.paramName)))
        }

        const watchEl = t.jsxElement(
          t.jsxOpeningElement(
            t.jsxIdentifier(watchTagName),
            [
              t.jsxAttribute(t.jsxIdentifier('control'), t.jsxExpressionContainer(controlId)),
              t.jsxAttribute(t.jsxIdentifier('name'), nameAttrValue),
              t.jsxAttribute(
                t.jsxIdentifier('render'),
                t.jsxExpressionContainer(
                  t.arrowFunctionExpression([renderParam], t.cloneNode(elPath.node)),
                ),
              ),
            ],
            true,
          ),
          null,
          [],
          true,
        )

        elPath.replaceWith(watchEl)
        elPath.skip()
      },
      JSXExpressionContainer(containerPath) {
        if (containerPath.parentPath.isJSXAttribute()) return

        const watchReads = []
        const seenKeys = new Map()

        containerPath.traverse({
          MemberExpression(memPath) {
            if (memPath.node.computed || !t.isIdentifier(memPath.node.property, { name: 'value' })) {
              return
            }
            if (
              memPath.parentPath.isMemberExpression() &&
              memPath.parentPath.node.object === memPath.node &&
              !memPath.parentPath.node.computed &&
              t.isIdentifier(memPath.parentPath.node.property, { name: 'value' })
            ) {
              return
            }
            let cur = memPath.parentPath
            while (cur && cur !== containerPath) {
              if (cur.isFunction()) return
              cur = cur.parentPath
            }

            const resolved = resolveFieldExpr(memPath.node.object, ctx, rowBindings, {
              allowValueSegment: true,
            })
            if (!resolved) return
            const key = segmentsToKey(resolved.segments)
            if (!seenKeys.has(key)) {
              const short = resolved.segments[resolved.segments.length - 1]
              const paramIdent = containerPath.scope.generateUidIdentifier(
                ns(`w_${typeof short === 'string' ? short : seenKeys.size}`),
              )
              seenKeys.set(key, { segments: resolved.segments, paramName: paramIdent.name })
            }
            watchReads.push({ memPath, key })
          },
        })

        if (watchReads.length === 0) return

        const entries = [...seenKeys.values()]
        for (const read of watchReads) {
          const info = seenKeys.get(read.key)
          read.memPath.replaceWith(t.identifier(info.paramName))
        }

        const controlId = requireRHF(ctx, 'control')
        const watchTagName = ensureRhfValueImport('Watch')

        let nameAttrValue
        let renderParam
        if (entries.length === 1) {
          const pathExpr = segmentsToPathExpr(entries[0].segments)
          nameAttrValue = t.isStringLiteral(pathExpr)
            ? pathExpr
            : t.jsxExpressionContainer(pathExpr)
          renderParam = t.identifier(entries[0].paramName)
        } else {
          nameAttrValue = t.jsxExpressionContainer(
            t.arrayExpression(entries.map((e) => segmentsToPathExpr(e.segments))),
          )
          renderParam = t.arrayPattern(entries.map((e) => t.identifier(e.paramName)))
        }

        const watchEl = t.jsxElement(
          t.jsxOpeningElement(
            t.jsxIdentifier(watchTagName),
            [
              t.jsxAttribute(t.jsxIdentifier('control'), t.jsxExpressionContainer(controlId)),
              t.jsxAttribute(t.jsxIdentifier('name'), nameAttrValue),
              t.jsxAttribute(
                t.jsxIdentifier('render'),
                t.jsxExpressionContainer(
                  t.arrowFunctionExpression([renderParam], containerPath.node.expression),
                ),
              ),
            ],
            true,
          ),
          null,
          [],
          true,
        )

        containerPath.replaceWith(watchEl)
        containerPath.skip()
      },
    })

    // Non-JSX `<field>.value` reads
    ctx.fnScopePath.traverse({
      MemberExpression(memPath) {
        if (memPath.node.computed || !t.isIdentifier(memPath.node.property, { name: 'value' })) {
          return
        }
        if (
          memPath.parentPath.isMemberExpression() &&
          memPath.parentPath.node.object === memPath.node &&
          !memPath.parentPath.node.computed &&
          t.isIdentifier(memPath.parentPath.node.property, { name: 'value' })
        ) {
          return
        }
        const resolved = resolveFieldExpr(memPath.node.object, ctx, rowBindings, {
          allowValueSegment: true,
        })
        if (!resolved) return

        let cur = memPath.parentPath
        while (cur && cur !== ctx.fnScopePath) {
          if (
            cur.isFunction() ||
            cur.isIfStatement() ||
            cur.isSwitchStatement() ||
            cur.isForStatement() ||
            cur.isWhileStatement()
          ) {
            fail(
              'RHF_VALUE_IN_CALLBACK_OR_BRANCH',
              `Cannot read "${segmentsToKey(resolved.segments)}.value" inside a nested function or conditional. Use getValues() or subscribe() instead.`,
              memPath.node,
            )
          }
          cur = cur.parentPath
        }

        const key = segmentsToKey(resolved.segments)
        if (!ctx.hoistedWatches.has(key)) {
          requireRHF(ctx, 'control')
          ensureRhfValueImport('useWatch')
          const uid = ctx.fnScope.generateUidIdentifier(
            ns(`watch_${key.replace(/[^a-zA-Z0-9_]/g, '_')}`),
          )
          ctx.hoistedWatches.set(key, {
            varName: uid.name,
            pathExpr: segmentsToPathExpr(resolved.segments),
          })
        }
        memPath.replaceWith(t.identifier(ctx.hoistedWatches.get(key).varName))
      },
    })

    // 3e. Transform `state.<prop>`, `f.state.<prop>`, `f.<formStateShortcut>`, and destructured `isSubmitting`
    //     into isolated `<FormState>` / `useFormState`
    const hasState = Boolean(ctx.stateId || ctx.stateBindings.size > 0 || ctx.formId)
    if (hasState) {
      const matchStateAccess = (path) => {
        if (
          ctx.stateId &&
          path.isMemberExpression() &&
          !path.node.computed &&
          t.isIdentifier(path.node.object, { name: ctx.stateId }) &&
          t.isIdentifier(path.node.property)
        ) {
          return path.node.property.name
        }
        if (
          ctx.formId &&
          path.isMemberExpression() &&
          !path.node.computed &&
          t.isMemberExpression(path.node.object) &&
          !path.node.object.computed &&
          t.isIdentifier(path.node.object.object, { name: ctx.formId }) &&
          t.isIdentifier(path.node.object.property, { name: 'state' }) &&
          t.isIdentifier(path.node.property)
        ) {
          return path.node.property.name
        }
        if (
          ctx.formId &&
          path.isMemberExpression() &&
          !path.node.computed &&
          t.isIdentifier(path.node.object, { name: ctx.formId }) &&
          t.isIdentifier(path.node.property) &&
          FORM_STATE_SHORTCUTS.has(path.node.property.name)
        ) {
          return path.node.property.name
        }
        if (
          path.isIdentifier() &&
          path.isReferencedIdentifier() &&
          ctx.stateBindings.has(path.node.name) &&
          !(path.parentPath.isObjectProperty() && path.parentPath.node.key === path.node)
        ) {
          return ctx.stateBindings.get(path.node.name)
        }
        return null
      }

      ctx.fnScopePath.traverse({
        JSXElement(elPath) {
          const stateProps = new Map()
          const matchedPaths = []
          const attrPaths = elPath.get('openingElement.attributes')

          for (const attrPath of attrPaths) {
            attrPath.traverse({
              enter(innerPath) {
                if (innerPath.isFunction()) {
                  innerPath.skip()
                  return
                }
                const propName = matchStateAccess(innerPath)
                if (!propName) return
                if (!stateProps.has(propName)) {
                  stateProps.set(
                    propName,
                    elPath.scope.generateUidIdentifier(ns(`fs_${propName}`)).name,
                  )
                }
                matchedPaths.push({ path: innerPath, propName })
                innerPath.skip()
              },
            })
          }

          if (matchedPaths.length === 0) return

          for (const childPath of elPath.get('children')) {
            childPath.traverse({
              enter(innerPath) {
                if (innerPath.isFunction()) {
                  innerPath.skip()
                  return
                }
                const propName = matchStateAccess(innerPath)
                if (!propName) return
                if (!stateProps.has(propName)) {
                  stateProps.set(
                    propName,
                    elPath.scope.generateUidIdentifier(ns(`fs_${propName}`)).name,
                  )
                }
                matchedPaths.push({ path: innerPath, propName })
                innerPath.skip()
              },
            })
          }

          for (const m of matchedPaths) {
            m.path.replaceWith(t.identifier(stateProps.get(m.propName)))
          }

          const controlId = requireRHF(ctx, 'control')
          const formStateTagName = ensureRhfValueImport('FormState')

          const renderParam = t.objectPattern(
            [...stateProps.entries()].map(([orig, local]) =>
              t.objectProperty(t.identifier(orig), t.identifier(local), false, orig === local),
            ),
          )

          const formStateEl = t.jsxElement(
            t.jsxOpeningElement(
              t.jsxIdentifier(formStateTagName),
              [
                t.jsxAttribute(t.jsxIdentifier('control'), t.jsxExpressionContainer(controlId)),
                t.jsxAttribute(
                  t.jsxIdentifier('render'),
                  t.jsxExpressionContainer(
                    t.arrowFunctionExpression([renderParam], t.cloneNode(elPath.node)),
                  ),
                ),
              ],
              true,
            ),
            null,
            [],
            true,
          )

          elPath.replaceWith(formStateEl)
          elPath.skip()
        },
        JSXExpressionContainer(containerPath) {
          if (containerPath.parentPath.isJSXAttribute()) return
          const stateProps = new Map()
          const matchedPaths = []

          containerPath.traverse({
            enter(innerPath) {
              if (innerPath.isFunction()) {
                innerPath.skip()
                return
              }
              const propName = matchStateAccess(innerPath)
              if (!propName) return
              if (!stateProps.has(propName)) {
                stateProps.set(
                  propName,
                  containerPath.scope.generateUidIdentifier(ns(`fs_${propName}`)).name,
                )
              }
              matchedPaths.push({ path: innerPath, propName })
              innerPath.skip()
            },
          })

          if (matchedPaths.length === 0) return

          for (const m of matchedPaths) {
            m.path.replaceWith(t.identifier(stateProps.get(m.propName)))
          }

          const controlId = requireRHF(ctx, 'control')
          const formStateTagName = ensureRhfValueImport('FormState')

          const renderParam = t.objectPattern(
            [...stateProps.entries()].map(([orig, local]) =>
              t.objectProperty(t.identifier(orig), t.identifier(local), false, orig === local),
            ),
          )

          const formStateEl = t.jsxElement(
            t.jsxOpeningElement(
              t.jsxIdentifier(formStateTagName),
              [
                t.jsxAttribute(t.jsxIdentifier('control'), t.jsxExpressionContainer(controlId)),
                t.jsxAttribute(
                  t.jsxIdentifier('render'),
                  t.jsxExpressionContainer(
                    t.arrowFunctionExpression([renderParam], containerPath.node.expression),
                  ),
                ),
              ],
              true,
            ),
            null,
            [],
            true,
          )

          containerPath.replaceWith(formStateEl)
          containerPath.skip()
        },
      })

      // Non-JSX `state` reads: top-level -> hoisted `useFormState({ control })`, inside callback/branch -> error
      ctx.fnScopePath.traverse({
        enter(innerPath) {
          const propName = matchStateAccess(innerPath)
          if (!propName) return

          let cur = innerPath.parentPath
          while (cur && cur !== ctx.fnScopePath) {
            if (
              cur.isFunction() ||
              cur.isIfStatement() ||
              cur.isSwitchStatement() ||
              cur.isForStatement() ||
              cur.isWhileStatement()
            ) {
              fail(
                'RHF_STATE_IN_CALLBACK_OR_BRANCH',
                `Cannot read form state "${propName}" inside a nested function or conditional. Use formState or subscribe() instead.`,
                innerPath.node,
              )
            }
            cur = cur.parentPath
          }

          if (!ctx.hoistedFormStateVar) {
            requireRHF(ctx, 'control')
            ensureRhfValueImport('useFormState')
            ctx.hoistedFormStateVar = ctx.fnScope.generateUidIdentifier(ns('formState')).name
          }
          innerPath.replaceWith(
            t.memberExpression(t.identifier(ctx.hoistedFormStateVar), t.identifier(propName)),
          )
          innerPath.skip()
        },
      })
    }

    // 3f. Finalize `useForm` destructuring & insert hoisted hooks
    const hoistedStatements = []

    if ((ctx.hasRestDestructure || ctx.needsRawFormVar) && ctx.tempFormVarName) {
      const initCall = t.cloneNode(ctx.declaratorPath.node.init)
      ctx.declaratorPath.node.id = t.identifier(ctx.tempFormVarName)
      ctx.declaratorPath.node.init = initCall
      if (ctx.injectedRHFKeys.size > 0) {
        hoistedStatements.push(
          t.variableDeclaration('const', [
            t.variableDeclarator(
              t.objectPattern(
                [...ctx.injectedRHFKeys.entries()].map(([rhfKey, localName]) =>
                  t.objectProperty(
                    t.identifier(rhfKey),
                    t.identifier(localName),
                    false,
                    rhfKey === localName,
                  ),
                ),
              ),
              t.identifier(ctx.tempFormVarName),
            ),
          ]),
        )
      }
      if (ctx.keptProps.length > 0) {
        hoistedStatements.push(
          t.variableDeclaration('const', [
            t.variableDeclarator(
              t.objectPattern(ctx.keptProps),
              t.identifier(ctx.tempFormVarName),
            ),
          ]),
        )
      }
    } else {
      const finalProps = [...ctx.keptProps]
      for (const [rhfKey, localName] of ctx.injectedRHFKeys.entries()) {
        finalProps.push(
          t.objectProperty(
            t.identifier(rhfKey),
            t.identifier(localName),
            false,
            rhfKey === localName,
          ),
        )
      }
      ctx.declaratorPath.node.id = t.objectPattern(finalProps)
    }

    for (const arrInfo of ctx.fieldArrays.values()) {
      const controlId = requireRHF(ctx, 'control')
      const useFieldArrayFn = ensureRhfValueImport('useFieldArray')
      hoistedStatements.push(
        t.variableDeclaration('const', [
          t.variableDeclarator(
            t.identifier(arrInfo.varName),
            t.callExpression(t.identifier(useFieldArrayFn), [
              t.objectExpression([
                t.objectProperty(
                  t.identifier('control'),
                  controlId,
                  false,
                  t.isIdentifier(controlId) && controlId.name === 'control',
                ),
                t.objectProperty(t.identifier('name'), arrInfo.pathExpr),
              ]),
            ]),
          ),
        ]),
      )
    }

    for (const wInfo of ctx.hoistedWatches.values()) {
      const controlId = requireRHF(ctx, 'control')
      const useWatchFn = ensureRhfValueImport('useWatch')
      hoistedStatements.push(
        t.variableDeclaration('const', [
          t.variableDeclarator(
            t.identifier(wInfo.varName),
            t.callExpression(t.identifier(useWatchFn), [
              t.objectExpression([
                t.objectProperty(
                  t.identifier('control'),
                  controlId,
                  false,
                  t.isIdentifier(controlId) && controlId.name === 'control',
                ),
                t.objectProperty(t.identifier('name'), wInfo.pathExpr),
              ]),
            ]),
          ),
        ]),
      )
    }

    if (ctx.hoistedFormStateVar) {
      const controlId = requireRHF(ctx, 'control')
      const useFormStateFn = ensureRhfValueImport('useFormState')
      hoistedStatements.push(
        t.variableDeclaration('const', [
          t.variableDeclarator(
            t.identifier(ctx.hoistedFormStateVar),
            t.callExpression(t.identifier(useFormStateFn), [
              t.objectExpression([
                t.objectProperty(
                  t.identifier('control'),
                  controlId,
                  false,
                  t.isIdentifier(controlId) && controlId.name === 'control',
                ),
              ]),
            ]),
          ),
        ]),
      )
    }

    if (hoistedStatements.length > 0) {
      ctx.declStatementPath.insertAfter(hoistedStatements)
    }

    // 3g. Post-pass safety gate: fail at build time if ANY reference to a stripped macro binding escaped!
    ctx.fnScopePath.scope.crawl()
    ctx.fnScopePath.traverse({
      Identifier(idPath) {
        if (!ctx.strippedLocalNames.has(idPath.node.name)) return
        if (!idPath.isReferencedIdentifier()) return
        if (idPath.findParent((p) => p.isTSType() || p.isTSTypeAnnotation())) return
        const b = idPath.scope.getBinding(idPath.node.name)
        if (b && b.scope !== ctx.fnScope) return
        fail(
          'RHF_ESCAPED_MACRO_HANDLE',
          `"${idPath.node.name}" is a compile-time handle and cannot be used as a runtime value here.`,
          idPath.node,
        )
      },
    })
  }

  // Step 4: Rewrite macro import -> pure 'react-hook-form' (+ optional aliased standardSchemaResolver)
  // Drop `Form` import if it was only used for macro `<Form schema={...}>` and no longer referenced.
  let keepFormImport = true
  if (usedMacroFormComponent && formComponentLocalName) {
    programScope.crawl()
    const formBinding = programScope.getBinding(formComponentLocalName)
    if (!formBinding || formBinding.referencePaths.length === 0) {
      keepFormImport = false
    }
  }

  const keptSpecifiers = macroImportPath.node.specifiers.filter((spec) => {
    if (!t.isImportSpecifier(spec)) return true
    const imported = t.isIdentifier(spec.imported) ? spec.imported.name : spec.imported.value
    const isType = macroImportPath.node.importKind === 'type' || spec.importKind === 'type'
    if (isType && MACRO_ONLY_TYPES.has(imported)) return false
    if (!isType && !keepFormImport && imported === 'Form' && spec.local.name === formComponentLocalName) {
      return false
    }
    return true
  })

  for (const [imported, local] of extraRhfValueImports.entries()) {
    keptSpecifiers.push(t.importSpecifier(t.identifier(local), t.identifier(imported)))
  }
  for (const [imported, local] of extraRhfTypeImports.entries()) {
    const spec = t.importSpecifier(t.identifier(local), t.identifier(imported))
    spec.importKind = 'type'
    keptSpecifiers.push(spec)
  }

  macroImportPath.node.source = t.stringLiteral('react-hook-form')
  macroImportPath.node.specifiers = keptSpecifiers

  if (standardSchemaResolverLocal) {
    macroImportPath.insertAfter(
      t.importDeclaration(
        [
          t.importSpecifier(
            t.identifier(standardSchemaResolverLocal),
            t.identifier('standardSchemaResolver'),
          ),
        ],
        t.stringLiteral('@hookform/resolvers/standard-schema'),
      ),
    )
  }

  const output = generate(
    ast,
    {
      retainLines: false,
      compact: false,
      sourceMaps: true,
      sourceFileName: filename,
    },
    code,
  )
  return {
    code: output.code,
    map: output.map,
    changed: true,
    hasFieldHandleTypeRewrite,
    fileHash,
  }
}
