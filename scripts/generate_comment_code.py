#!/usr/bin/env python3
"""Generate the V1 comment code for a decimal UID."""

import argparse
import base64


_BASE36_DIGITS = "0123456789abcdefghijklmnopqrstuvwxyz"


def _to_base36(value: int) -> str:
    if value == 0:
        return "0"

    digits = []
    while value:
        value, remainder = divmod(value, 36)
        digits.append(_BASE36_DIGITS[remainder])
    return "".join(reversed(digits))


def generate_comment_code(uid: int) -> str:
    """Reproduce the encoding and 32-bit hash shown in the formula."""
    code = f"b.{_to_base36(uid)}"
    encoded_bytes = bytes(
        ord(char) ^ ((153 + 29 * index) % 256)
        for index, char in enumerate(code)
    )
    encoded = base64.b64encode(encoded_bytes).decode("ascii")
    encoded = encoded.replace("+", "-").replace("/", "_").rstrip("=")

    hash_value = 0x811C9DC5
    for char in code:
        hash_value = ((hash_value ^ ord(char)) * 0x01000193) & 0xFFFFFFFF

    return f"V1.{encoded}.{_to_base36(hash_value)}"


def _parse_uid(value: str) -> int:
    try:
        uid = int(value, 10)
    except ValueError as error:
        raise argparse.ArgumentTypeError("UID must be a decimal integer") from error
    if uid < 0:
        raise argparse.ArgumentTypeError("UID must not be negative")
    return uid


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Generate the V1 comment code for a decimal UID."
    )
    parser.add_argument("uid", type=_parse_uid, help="decimal UID")
    args = parser.parse_args()
    print(generate_comment_code(args.uid))


if __name__ == "__main__":
    main()
