"""例外寫進日誌時的說法。"""


def describe_failure(exc: BaseException) -> str:
    """例外的型別加訊息，給日誌的失敗原因用。

    只寫 str(exc) 不夠：httpx 的逾時（ReadTimeout 等）與連線被重設時的 ReadError，str() 都是空字串，
    失敗原因會是一片空白
    """
    message = str(exc)
    return f"{type(exc).__name__}: {message}" if message else type(exc).__name__
