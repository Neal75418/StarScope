/**
 * 擋重複裝了兩次（同一份文件多一個監聽器）時，按一下、按住都跟裝一次一樣。
 *
 * 單獨一個檔：正式的 API 沒有拆除函式，多出來的監聽器會留到這個檔跑完；vitest 每個測試檔有自己的 jsdom 與模組，
 * 放在這裡就碰不到別的測試。
 */
import { it, expect, vi } from "vitest";
import { userEvent } from "@testing-library/user-event";
import { installRepeatKeyGuard } from "../repeatKeyGuard";

it("installing it a second time still presses once for one press and once while held", async () => {
  // src/test/setup.ts 已經裝了一次。同一個 keydown 被判兩次的話，第二次把第一次記下的自己當成上一下：按一下也被當成重複
  installRepeatKeyGuard();
  const user = userEvent.setup();
  document.body.innerHTML = '<button id="a">a</button>';
  const button = document.getElementById("a") as HTMLButtonElement;
  const onClick = vi.fn();
  button.addEventListener("click", onClick);
  button.focus();

  await user.keyboard("{Enter}");
  expect(onClick).toHaveBeenCalledTimes(1);

  await user.keyboard("{Enter>4/}");
  expect(onClick).toHaveBeenCalledTimes(2);
});
