import { logger } from "../utils/logger.js";

const MAIN_VIDEO_FIELD_ATTR = "主图视频";
const SMART_VIDEO_MENU_TEXT = "智能成片";
const GENERATE_BUTTON_PATTERN = /^(立即生成|一键生成)$/;
const APPLY_BUTTON_PATTERN = /^(立即应用|应用视频|确认应用)$/;
const DELETE_LABEL_PATTERN = /删除|移除|delete|remove/i;

/**
 * 语义定位「主图视频」表单容器：
 * 优先按 attr-field-id="主图视频"，兜底按可见标签文案向上回溯表单行，不依赖任何哈希 class。
 */
async function resolveMainVideoField(page) {
  const byAttr = page.locator(`[attr-field-id="${MAIN_VIDEO_FIELD_ATTR}"]`).first();
  if ((await byAttr.count().catch(() => 0)) > 0) {
    return byAttr;
  }

  const marked = await page
    .evaluate((labelText) => {
      document
        .querySelectorAll("[data-yishe-main-video-field]")
        .forEach((n) => n.removeAttribute("data-yishe-main-video-field"));
      const normalize = (s) => String(s || "").replace(/\s+/g, "").trim();
      const spans = Array.from(document.querySelectorAll("span, div, label")).filter(
        (el) => normalize(el.textContent) === labelText && el.children.length <= 2,
      );
      for (const el of spans) {
        let cur = el.parentElement;
        for (let depth = 0; cur && depth < 8; depth += 1) {
          const rect = cur.getBoundingClientRect();
          if (rect.width >= 300 && rect.height >= 80 && rect.height <= 420) {
            cur.setAttribute("data-yishe-main-video-field", "1");
            return true;
          }
          cur = cur.parentElement;
        }
      }
      return false;
    }, MAIN_VIDEO_FIELD_ATTR)
    .catch(() => false);

  return marked ? page.locator('[data-yishe-main-video-field="1"]').first() : null;
}

/**
 * 语义检测主图视频区域是否已存在视频：
 * 识别可见的 <video>、<img> 或带 background-image: url(...) 的封面块（>=40x40），不依赖 class。
 */
async function inspectExistingMainVideo(field) {
  return await field
    .evaluate((root) => {
      root
        .querySelectorAll("[data-yishe-video-thumb]")
        .forEach((n) => n.removeAttribute("data-yishe-video-thumb"));
      const isVisible = (el) => {
        if (!(el instanceof HTMLElement)) return false;
        const st = window.getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return (
          st.display !== "none" &&
          st.visibility !== "hidden" &&
          Number(st.opacity) > 0 &&
          r.width >= 40 &&
          r.height >= 40
        );
      };
      const mediaEl = Array.from(root.querySelectorAll("*")).find((el) => {
        if (!isVisible(el)) return false;
        if (el.tagName === "VIDEO" || el.tagName === "IMG") return true;
        const bg = window.getComputedStyle(el).backgroundImage || "";
        return bg && bg !== "none" && bg.includes("url(");
      });
      if (!mediaEl) {
        return { hasVideo: false };
      }
      mediaEl.setAttribute("data-yishe-video-thumb", "1");
      const r = mediaEl.getBoundingClientRect();
      return {
        hasVideo: true,
        tag: mediaEl.tagName,
        rect: {
          x: Math.round(r.x),
          y: Math.round(r.y),
          w: Math.round(r.width),
          h: Math.round(r.height),
        },
      };
    })
    .catch(() => ({ hasVideo: false }));
}

async function scrollElementToCenter(locator) {
  await locator
    .evaluate((el) => {
      if (el instanceof HTMLElement) {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      }
    })
    .catch(() => undefined);
}

async function dispatchJsHover(locator) {
  await locator
    .evaluate((el) => {
      if (!(el instanceof HTMLElement)) return;
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      const r = el.getBoundingClientRect();
      const init = {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: r.left + r.width / 2,
        clientY: r.top + r.height / 2,
      };
      ["pointerover", "mouseover", "mouseenter", "pointerenter", "mousemove"].forEach(
        (type) => el.dispatchEvent(new MouseEvent(type, init)),
      );
    })
    .catch(() => undefined);
}

/**
 * 删除已有的主图视频（参考主图清理语义：悬停封面 → 定位删除图标 → 点击 → 确认消失）。
 */
export async function clearMainVideo(page, { hoverMode = "native" } = {}) {
  const field = await resolveMainVideoField(page);
  if (!field) {
    return { fieldFound: false, hadVideo: false, deleted: false };
  }

  await scrollElementToCenter(field);
  await page.waitForTimeout(200);
  let hadVideo = false;

  for (let round = 1; round <= 3; round += 1) {
    const state = await inspectExistingMainVideo(field);
    if (!state.hasVideo) {
      if (hadVideo) {
        logger.info("抖店主图视频逻辑：旧主图视频已清理完成");
      }
      return { fieldFound: true, hadVideo, deleted: hadVideo };
    }
    hadVideo = true;

    const thumb = field.locator('[data-yishe-video-thumb="1"]').first();
    await scrollElementToCenter(thumb);
    if (hoverMode === "js") {
      await dispatchJsHover(thumb);
    } else {
      await thumb.hover({ force: true }).catch(() => dispatchJsHover(thumb));
    }
    await page.waitForTimeout(350);

    const clickResult = await field
      .evaluate((root) => {
        const thumbEl = root.querySelector('[data-yishe-video-thumb="1"]');
        const card = thumbEl?.parentElement || root;
        const normalize = (s) => String(s || "").replace(/\s+/g, " ").trim();
        const isVisible = (el) => {
          if (!(el instanceof HTMLElement)) return false;
          const st = window.getComputedStyle(el);
          const r = el.getBoundingClientRect();
          return (
            st.display !== "none" &&
            st.visibility !== "hidden" &&
            Number(st.opacity) > 0 &&
            r.width > 0 &&
            r.height > 0
          );
        };

        // 1) 优先语义匹配（aria-label / title / 文本含“删除”）
        const semanticTarget = Array.from(card.querySelectorAll("*")).find((el) => {
          if (!isVisible(el) || el.children.length > 2) return false;
          const label = [
            el.getAttribute("aria-label"),
            el.getAttribute("title"),
            normalize(el.textContent),
          ]
            .filter(Boolean)
            .join(" ");
          return /删除|移除|delete|remove/i.test(label);
        });

        // 2) 其次找 hover 遮罩条里的多图标组（通常是 [预览, 删除]，取最后一个）
        let target = semanticTarget || null;
        if (!target) {
          const svgs = Array.from(card.querySelectorAll("svg")).filter((svg) => {
            const p = svg.parentElement;
            if (!p || !isVisible(p)) return false;
            const r = svg.getBoundingClientRect();
            return r.width >= 8 && r.width <= 32 && r.height >= 8 && r.height <= 32;
          });
          const groups = new Map();
          for (const svg of svgs) {
            const container = svg.parentElement?.parentElement;
            if (!container) continue;
            if (!groups.has(container)) groups.set(container, []);
            groups.get(container).push(svg.parentElement);
          }
          for (const [, items] of groups.entries()) {
            if (items.length >= 2) {
              target = items[items.length - 1];
              break;
            }
          }
          if (!target && svgs.length > 0) {
            target = svgs[svgs.length - 1].parentElement;
          }
        }

        if (!(target instanceof HTMLElement)) {
          return { clicked: false, reason: "delete-button-not-found" };
        }

        const r = target.getBoundingClientRect();
        const init = {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX: r.left + r.width / 2,
          clientY: r.top + r.height / 2,
        };
        ["pointerdown", "mousedown", "pointerup", "mouseup", "click"].forEach((type) =>
          target.dispatchEvent(new MouseEvent(type, init)),
        );
        return { clicked: true };
      })
      .catch((error) => ({ clicked: false, reason: error?.message || String(error) }));

    logger.info(`抖店主图视频逻辑：第 ${round} 轮删除旧视频尝试`, clickResult);
    if (!clickResult?.clicked) {
      await page.waitForTimeout(300);
      continue;
    }

    // 等待封面消失
    const cleared = await page
      .waitForFunction(
        (attrId) => {
          const root =
            document.querySelector(`[attr-field-id="${attrId}"]`) ||
            document.querySelector('[data-yishe-main-video-field="1"]');
          if (!root) return true;
          return !Array.from(root.querySelectorAll("*")).some((el) => {
            if (!(el instanceof HTMLElement)) return false;
            const st = window.getComputedStyle(el);
            const r = el.getBoundingClientRect();
            if (
              st.display === "none" ||
              st.visibility === "hidden" ||
              Number(st.opacity) <= 0 ||
              r.width < 40 ||
              r.height < 40
            ) {
              return false;
            }
            if (el.tagName === "VIDEO" || el.tagName === "IMG") return true;
            const bg = st.backgroundImage || "";
            return bg && bg !== "none" && bg.includes("url(");
          });
        },
        MAIN_VIDEO_FIELD_ATTR,
        { timeout: 6000 },
      )
      .then(() => true)
      .catch(() => false);

    if (cleared) {
      logger.info("抖店主图视频逻辑：旧主图视频已删除");
      return { fieldFound: true, hadVideo: true, deleted: true };
    }
  }

  const finalState = await inspectExistingMainVideo(field);
  return {
    fieldFound: true,
    hadVideo,
    deleted: hadVideo && !finalState.hasVideo,
  };
}

/**
 * 定位空态下的主图视频上传触发框（优先 <label>，兜底 60~200px 上传方框）。
 */
async function resolveEmptyUploadTrigger(field) {
  const label = field.locator("label").first();
  if ((await label.count().catch(() => 0)) > 0 && (await label.isVisible().catch(() => false))) {
    return label;
  }

  const marked = await field
    .evaluate((root) => {
      root
        .querySelectorAll("[data-yishe-video-upload-box]")
        .forEach((n) => n.removeAttribute("data-yishe-video-upload-box"));
      const boxes = Array.from(root.querySelectorAll("div, span, button, label")).filter((el) => {
        if (!(el instanceof HTMLElement)) return false;
        const st = window.getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return (
          st.display !== "none" &&
          st.visibility !== "hidden" &&
          r.width >= 60 &&
          r.width <= 200 &&
          r.height >= 60 &&
          r.height <= 200
        );
      });
      boxes.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.width * ra.height - rb.width * rb.height;
      });
      if (!boxes[0]) return false;
      boxes[0].setAttribute("data-yishe-video-upload-box", "1");
      return true;
    })
    .catch(() => false);

  return marked ? field.locator('[data-yishe-video-upload-box="1"]').first() : null;
}

/**
 * 安全关闭可能残留的「AI智能成片」抽屉，避免遮挡后续表单与发布按钮。
 */
async function closeSmartVideoDrawerIfOpen(page) {
  try {
    const closed = await page.evaluate(() => {
      const isVisible = (el) => {
        if (!(el instanceof HTMLElement)) return false;
        const st = window.getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return (
          st.display !== "none" &&
          st.visibility !== "hidden" &&
          Number(st.opacity) > 0 &&
          r.width > 0 &&
          r.height > 0
        );
      };
      const drawer = Array.from(
        document.querySelectorAll('[role="dialog"], [class*="drawer-open"], [class*="Drawer"]'),
      ).find((el) => isVisible(el) && /智能成片/.test(el.textContent || ""));
      if (!drawer) return false;
      const closeBtn = Array.from(
        drawer.querySelectorAll('button, [role="button"]'),
      ).find((btn) => {
        if (!isVisible(btn)) return false;
        const label = [
          btn.getAttribute("aria-label"),
          btn.getAttribute("title"),
          String(btn.className || ""),
          String(btn.textContent || "").trim(),
        ].join(" ");
        return /close|关闭|取消/i.test(label);
      });
      if (closeBtn instanceof HTMLElement) {
        closeBtn.click();
        return true;
      }
      return false;
    });
    if (closed) {
      await page.waitForTimeout(400);
      return;
    }
    await page.keyboard.press("Escape").catch(() => undefined);
    await page.waitForTimeout(300);
  } catch {
    // ignore
  }
}

/**
 * 查找当前可见的语义按钮：优先返回未禁用的按钮（避免列表里旧的禁用按钮遮蔽新生成的可用按钮）。
 */
async function findVisibleActionButton(page, pattern) {
  const byRole = page.getByRole("button", { name: pattern });
  const count = await byRole.count().catch(() => 0);
  let disabledFallback = null;
  for (let i = 0; i < count; i += 1) {
    const candidate = byRole.nth(i);
    if (!(await candidate.isVisible().catch(() => false))) continue;
    const disabled = await candidate
      .evaluate((el) => {
        return (
          !!el.disabled ||
          el.getAttribute("aria-disabled") === "true" ||
          /disabled|loading/i.test(String(el.className || ""))
        );
      })
      .catch(() => true);
    if (!disabled) {
      return { locator: candidate, visible: true, disabled: false };
    }
    if (!disabledFallback) {
      disabledFallback = { locator: candidate, visible: true, disabled: true };
    }
  }
  return disabledFallback || { locator: null, visible: false, disabled: true };
}

/**
 * 等待主图区域的远端图片上传稳定（至少 minCount 张非 blob/data 的 https 主图），
 * 避免刚上传完立刻调「智能成片」时抖店后端读取不到新主图而报“质量合格主图少于3张”。
 */
async function waitForRemoteMainImagesReady(page, { minCount = 3, timeoutMs = 12000 } = {}) {
  const ready = await page
    .waitForFunction(
      (min) => {
        const field = document.querySelector('[attr-field-id="主图"]');
        if (!field) return true;
        const remoteImgs = Array.from(field.querySelectorAll("img")).filter((img) => {
          const src = img.currentSrc || img.src || "";
          const w = img.naturalWidth || img.width || 0;
          const h = img.naturalHeight || img.height || 0;
          return /^https?:\/\//i.test(src) && (w > 32 || h > 32);
        });
        return remoteImgs.length >= min;
      },
      minCount,
      { timeout: timeoutMs },
    )
    .then(() => true)
    .catch(() => false);
  if (!ready) {
    logger.warn(`抖店主图视频逻辑：等待远端主图就绪超时（期望 >=${minCount} 张），继续尝试智能成片`);
  }
  return ready;
}

async function inspectDrawerFailures(page) {
  return await page
    .evaluate(() => {
      const isVisible = (el) => {
        if (!(el instanceof HTMLElement)) return false;
        const st = window.getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return (
          st.display !== "none" &&
          st.visibility !== "hidden" &&
          Number(st.opacity) > 0 &&
          r.width > 0 &&
          r.height > 0
        );
      };
      const failNodes = Array.from(document.querySelectorAll("div, span, p")).filter(
        (el) =>
          isVisible(el) &&
          el.children.length === 0 &&
          /生成失败/.test(String(el.innerText || "").trim()) &&
          String(el.innerText || "").trim().length <= 40,
      );
      const latestText = failNodes[0]
        ? String(failNodes[0].parentElement?.innerText || failNodes[0].innerText || "")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 100)
        : "";
      return { count: failNodes.length, latestText };
    })
    .catch(() => ({ count: 0, latestText: "" }));
}

/**
 * 抖店主图视频智能成片完整流程（最精简、纯语义定位）：
 * 0. 等待新上传的主图同步到抖店远端（>=3 张 https 主图）
 * 1. 若已有主图视频 → 悬停删除并确认清空
 * 2. 居中滚动并悬停主图视频填入框 → 点击悬停菜单中的「智能成片」
 * 3. 等待抽屉弹出 → 点击「立即生成」（若平台偶发生成失败自动重试 1 次）
 * 4. 等待生成完成（「立即应用」变为可点击）→ 点击「立即应用」
 * 5. 校验主图视频框内已出现新视频
 */
export async function generateDoudianMainVideo(
  page,
  { hoverMode = "native", generateTimeoutMs = 90000, maxGenerateAttempts = 2 } = {},
) {
  const startedAt = Date.now();
  const result = {
    fieldFound: false,
    hadExistingVideo: false,
    deletedExistingVideo: false,
    drawerOpened: false,
    generateClicked: false,
    applied: false,
    verified: false,
    elapsedMs: 0,
    error: "",
  };

  try {
    const field = await resolveMainVideoField(page);
    if (!field) {
      result.error = "未找到主图视频区域";
      logger.warn(`抖店主图视频逻辑：${result.error}`);
      return result;
    }
    result.fieldFound = true;

    // 0. 等待主图全部上传为远端链接，避免抖店智能成片读不到刚上传的主图
    await waitForRemoteMainImagesReady(page, { minCount: 3, timeoutMs: 12000 });

    // 1. 删除已有主图视频
    const clearRes = await clearMainVideo(page, { hoverMode });
    result.hadExistingVideo = clearRes.hadVideo;
    result.deletedExistingVideo = clearRes.deleted;
    if (clearRes.hadVideo && !clearRes.deleted) {
      throw new Error("已有主图视频未能清理干净");
    }

    // 2. 居中滚动避免被底部固定发布栏遮挡，再悬停主图视频填入框 → 点击「智能成片」
    await scrollElementToCenter(field);
    await page.waitForTimeout(250);
    const trigger = await resolveEmptyUploadTrigger(field);
    if (!trigger) {
      throw new Error("未找到主图视频上传触发框");
    }
    await scrollElementToCenter(trigger);
    await page.waitForTimeout(200);

    let smartMenuClicked = false;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      // 先移开鼠标再悬停，确保弹出菜单可靠触发
      await page.mouse.move(10, 10).catch(() => undefined);
      await page.waitForTimeout(200);
      if (hoverMode === "js") {
        await dispatchJsHover(trigger);
      } else {
        await trigger
          .hover({ timeout: 2500 })
          .catch(() => trigger.hover({ force: true }))
          .catch(() => dispatchJsHover(trigger));
      }
      await page.waitForTimeout(600);

      const menuCandidates = page.getByText(SMART_VIDEO_MENU_TEXT, { exact: true });
      const menuCount = await menuCandidates.count().catch(() => 0);
      for (let i = menuCount - 1; i >= 0; i -= 1) {
        const item = menuCandidates.nth(i);
        if (await item.isVisible().catch(() => false)) {
          await item.click({ timeout: 3000 });
          smartMenuClicked = true;
          break;
        }
      }
      if (smartMenuClicked) break;
      await scrollElementToCenter(trigger);
      await page.waitForTimeout(250);
    }

    if (!smartMenuClicked) {
      throw new Error(`悬停主图视频框后未找到「${SMART_VIDEO_MENU_TEXT}」菜单项`);
    }
    logger.info("抖店主图视频逻辑：已点击「智能成片」，等待抽屉加载");

    // 3. 等待抽屉内「立即生成」按钮就绪
    const drawerDeadline = Date.now() + 12000;
    let genBtn = null;
    while (Date.now() < drawerDeadline) {
      const found = await findVisibleActionButton(page, GENERATE_BUTTON_PATTERN);
      if (found.visible && !found.disabled) {
        genBtn = found.locator;
        break;
      }
      await page.waitForTimeout(300);
    }
    if (!genBtn) {
      throw new Error("智能成片抽屉内未找到可点击的「立即生成」按钮");
    }
    result.drawerOpened = true;

    // 4. 点击「立即生成」并轮询等待「立即应用」可点击（平台偶发生成失败时自动重试 1 次）
    const totalAttempts = Math.max(1, Number(maxGenerateAttempts) || 2);
    let applyBtn = null;
    let lastFailReason = "";

    for (let genAttempt = 1; genAttempt <= totalAttempts; genAttempt += 1) {
      const baselineFail = await inspectDrawerFailures(page);
      const genFound = await findVisibleActionButton(page, GENERATE_BUTTON_PATTERN);
      if (!genFound.visible || genFound.disabled || !genFound.locator) {
        throw new Error(`第 ${genAttempt} 次点击「立即生成」时按钮不可用`);
      }

      await genFound.locator.click({ timeout: 5000 });
      result.generateClicked = true;
      logger.info(
        `抖店主图视频逻辑：已点击「立即生成」（第 ${genAttempt}/${totalAttempts} 次），等待成片生成...`,
      );

      const perAttemptTimeoutMs = Math.max(
        15000,
        Math.round((Number(generateTimeoutMs) || 90000) / totalAttempts),
      );
      const genDeadline = Date.now() + perAttemptTimeoutMs;
      let attemptFailed = false;

      while (Date.now() < genDeadline) {
        await page.waitForTimeout(1500);
        const found = await findVisibleActionButton(page, APPLY_BUTTON_PATTERN);
        if (found.visible && !found.disabled) {
          applyBtn = found.locator;
          break;
        }
        const curFail = await inspectDrawerFailures(page);
        if (curFail.count > baselineFail.count) {
          lastFailReason = curFail.latestText || "生成失败";
          attemptFailed = true;
          logger.warn(
            `抖店主图视频逻辑：第 ${genAttempt}/${totalAttempts} 次智能成片失败：${lastFailReason}`,
          );
          break;
        }
      }

      if (applyBtn) break;
      if (attemptFailed && genAttempt < totalAttempts) {
        await page.waitForTimeout(2000);
        continue;
      }
      if (attemptFailed) {
        throw new Error(`抖店智能成片返回失败：${lastFailReason}`);
      }
      if (genAttempt >= totalAttempts) {
        throw new Error(`等待智能成片生成超时（>${Math.round(generateTimeoutMs / 1000)}s）`);
      }
    }

    await applyBtn.click({ timeout: 5000 });
    result.applied = true;
    logger.info("抖店主图视频逻辑：已点击「立即应用」，等待视频回填确认");

    // 5. 校验主图视频区域已出现新视频封面
    const verified = await page
      .waitForFunction(
        (attrId) => {
          const root =
            document.querySelector(`[attr-field-id="${attrId}"]`) ||
            document.querySelector('[data-yishe-main-video-field="1"]');
          if (!root) return false;
          return Array.from(root.querySelectorAll("*")).some((el) => {
            if (!(el instanceof HTMLElement)) return false;
            const st = window.getComputedStyle(el);
            const r = el.getBoundingClientRect();
            if (
              st.display === "none" ||
              st.visibility === "hidden" ||
              Number(st.opacity) <= 0 ||
              r.width < 40 ||
              r.height < 40
            ) {
              return false;
            }
            if (el.tagName === "VIDEO" || el.tagName === "IMG") return true;
            const bg = st.backgroundImage || "";
            return bg && bg !== "none" && bg.includes("url(");
          });
        },
        MAIN_VIDEO_FIELD_ATTR,
        { timeout: 10000 },
      )
      .then(() => true)
      .catch(() => false);

    result.verified = verified;
    result.elapsedMs = Date.now() - startedAt;
    logger.info(
      `抖店主图视频逻辑：智能成片完成，verified=${verified}, elapsed=${(result.elapsedMs / 1000).toFixed(1)}s`,
    );
    return result;
  } catch (error) {
    result.error = error?.message || String(error || "");
    result.elapsedMs = Date.now() - startedAt;
    logger.warn(`抖店主图视频逻辑失败: ${result.error}`);
    await closeSmartVideoDrawerIfOpen(page);
    return result;
  }
}
