/**
 * GitHub 連線區塊裡卡片與橫幅共用的焦點救援。
 */

import { focusRescueRef } from "../../lib/focusRescue";

/**
 * 卡片整張換掉（連接、取消、中斷連線、授權有了結果）或橫幅關掉時，焦點若在裡面就落到區塊的標題。
 * 不落到換上的卡片的按鈕：那是下一步的動作（「連接 GitHub」、「中斷連線」），按下去就改了連線
 */
export const cardRescueRef = focusRescueRef({ to: ["region"] });
