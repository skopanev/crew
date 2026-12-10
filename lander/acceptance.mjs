// Require recorded passing results from every current Test.
const present = node => node.document?.present ?? node.present;
const tone = node => node.status?.tone || node.status;
export function passingTests(input, children) {
  const tests = children.filter(node => input.schema.types[node.kind]?.role === "test" && present(node));
  return tests.length > 0 && tests.every(node => tone(node) === "green" && node.result?.status === "pass" &&
    /^[a-f0-9]{40}$/.test(node.result.commit || ""));
}
