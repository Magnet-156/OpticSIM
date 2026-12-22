import ast, sys, inspect

old_root, new_root, listing = sys.argv[1:4]


def norm(tree, strip_docstrings):
    if strip_docstrings:
        for node in ast.walk(tree):
            if (
                isinstance(node, (ast.Module, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))
                and node.body
                and isinstance(node.body[0], ast.Expr)
                and isinstance(getattr(node.body[0], "value", None), ast.Constant)
                and isinstance(node.body[0].value.value, str)
            ):
                node.body[0].value.value = inspect.cleandoc(node.body[0].value.value)
    return ast.dump(tree)


exact = doc_only = different = 0
for path in [l.strip() for l in open(listing) if l.strip().endswith(".py")]:
    a = open(f"{old_root}/{path}").read()
    b = open(f"{new_root}/{path}").read()
    if norm(ast.parse(a), False) == norm(ast.parse(b), False):
        exact += 1
    elif norm(ast.parse(a), True) == norm(ast.parse(b), True):
        doc_only += 1
        print("docstring whitespace only:", path)
    else:
        different += 1
        print("DIFFERENT:", path)
print(
    f"python files: {exact} identical syntax tree, {doc_only} identical apart from docstring indentation, {different} different"
)
sys.exit(1 if different else 0)
