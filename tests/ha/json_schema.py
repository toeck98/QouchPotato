"""Minimal JSON Schema validator for the checked-in protocol schemas.

It knows exactly the keywords these schemas use. An unknown keyword is an error, so a
new one cannot be skipped silently.
"""

import json
from pathlib import Path
import re
from typing import Any

SCHEMA_DIR = Path(__file__).parents[2] / "packages" / "protocol" / "schema"

ANNOTATIONS = {"$id", "$schema", "default", "title", "readOnly", "format"}
KEYWORDS = ANNOTATIONS | {
    "additionalProperties",
    "anyOf",
    "const",
    "enum",
    "items",
    "maxItems",
    "maxLength",
    "maximum",
    "minItems",
    "minLength",
    "minimum",
    "oneOf",
    "pattern",
    "prefixItems",
    "properties",
    "propertyNames",
    "required",
    "type",
}


def load_schema(name: str) -> dict[str, Any]:
    """Load a schema of packages/protocol."""
    schema: dict[str, Any] = json.loads(
        (SCHEMA_DIR / f"{name}.json").read_text(encoding="utf-8")
    )
    return schema


def _has_type(value: Any, name: str) -> bool:
    if isinstance(value, bool):
        return name == "boolean"
    match name:
        case "object":
            return isinstance(value, dict)
        case "array":
            return isinstance(value, list)
        case "string":
            return isinstance(value, str)
        case "integer":
            return isinstance(value, int)
        case "number":
            return isinstance(value, int | float)
        case "null":
            return value is None
    return False


def _object_errors(schema: dict[str, Any], value: Any, path: str) -> list[str]:
    errors = [
        f"{path}: {key} is missing"
        for key in schema.get("required", [])
        if key not in value
    ]
    properties = schema.get("properties", {})
    for key, item in value.items():
        if key in properties:
            errors += schema_errors(properties[key], item, f"{path}/{key}")
        else:
            additional = schema.get("additionalProperties", True)
            errors += schema_errors(additional, item, f"{path}/{key}")
        errors += schema_errors(schema.get("propertyNames", True), key, f"{path}/{key}")
    return errors


def _array_errors(schema: dict[str, Any], value: Any, path: str) -> list[str]:
    errors = []
    if not schema.get("minItems", 0) <= len(value) <= schema.get("maxItems", 1 << 53):
        errors.append(f"{path}: wrong number of items")
    prefix = schema.get("prefixItems", [])
    for index, item in enumerate(value):
        item_schema = (
            prefix[index] if index < len(prefix) else schema.get("items", True)
        )
        errors += schema_errors(item_schema, item, f"{path}/{index}")
    return errors


def _scalar_errors(schema: dict[str, Any], value: Any, path: str) -> list[str]:
    errors = []
    if isinstance(value, str):
        if not (
            schema.get("minLength", 0) <= len(value) <= schema.get("maxLength", 1 << 53)
        ):
            errors.append(f"{path}: wrong length")
        if "pattern" in schema and not re.search(schema["pattern"], value):
            errors.append(f"{path}: does not match the pattern")
    elif (
        isinstance(value, int | float)
        and not isinstance(value, bool)
        and (
            value < schema.get("minimum", value) or value > schema.get("maximum", value)
        )
    ):
        errors.append(f"{path}: out of range")
    return errors


def schema_errors(schema: Any, value: Any, path: str = "") -> list[str]:
    """Return all violations of the schema."""
    if schema is True:
        return []
    if schema is False:
        return [f"{path}: is not allowed"]
    if unknown := schema.keys() - KEYWORDS:
        raise NotImplementedError(f"unknown JSON Schema keywords: {unknown}")

    if "type" in schema:
        types = schema["type"]
        if not any(
            _has_type(value, name)
            for name in ([types] if isinstance(types, str) else types)
        ):
            return [f"{path}: is not of type {types}"]
    errors = []
    if "const" in schema and value != schema["const"]:
        errors.append(f"{path}: is not {schema['const']!r}")
    if "enum" in schema and value not in schema["enum"]:
        errors.append(f"{path}: is not one of {schema['enum']}")
    for keyword in ("anyOf", "oneOf"):
        if keyword in schema:
            results = [schema_errors(option, value, path) for option in schema[keyword]]
            matches = sum(not result for result in results)
            if matches == 0 or (keyword == "oneOf" and matches > 1):
                errors.append(f"{path}: {matches} matches for {keyword}: {results}")
    if isinstance(value, dict):
        errors += _object_errors(schema, value, path)
    elif isinstance(value, list):
        errors += _array_errors(schema, value, path)
    else:
        errors += _scalar_errors(schema, value, path)
    return errors
