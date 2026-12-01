export async function resolve(specifier, context, nextResolve) {
    if (specifier === 'sdk') {
        return {
            shortCircuit: true,
            url: new URL('./sdk-mock.mjs', import.meta.url).href,
        };
    }
    if (specifier === 'sdk/db') {
        return {
            shortCircuit: true,
            url: new URL('./sdk-db-mock.mjs', import.meta.url).href,
        };
    }
    return nextResolve(specifier, context);
}
