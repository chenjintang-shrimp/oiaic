// Fluent Reveal highlight + Win10 tile press tilt + mobile nav
(() => {
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;

  document.querySelectorAll(".reveal").forEach((el) => {
    el.addEventListener("pointermove", (e) => {
      const r = el.getBoundingClientRect();
      el.style.setProperty("--mx", `${e.clientX - r.left}px`);
      el.style.setProperty("--my", `${e.clientY - r.top}px`);
    });
    if (reduce) return;
    const press = (e) => {
      const r = el.getBoundingClientRect();
      const dx = (e.clientX - r.left) / r.width - 0.5;
      const dy = (e.clientY - r.top) / r.height - 0.5;
      // Win10 tiles tilt away from the press point
      el.classList.add("pressed");
      el.style.transform = `perspective(800px) rotateX(${(-dy * 6).toFixed(2)}deg) rotateY(${(dx * 6).toFixed(2)}deg) scale(0.97)`;
    };
    const release = () => {
      el.classList.remove("pressed");
      el.style.transform = "";
    };
    el.addEventListener("pointerdown", press);
    el.addEventListener("pointerup", release);
    el.addEventListener("pointerleave", release);
    el.addEventListener("pointercancel", release);
  });

  const nav = document.querySelector(".nav");
  nav?.querySelector(".nav-toggle")?.addEventListener("click", () => nav.classList.toggle("open"));

  // Win10 Live Tiles: each tile rolls upward on its own random idle timer; pauses on hover
  if (!reduce) {
    document.querySelectorAll(".tile.live").forEach((tile) => {
      const track = tile.querySelector(".faces");
      if (!track) return;
      const total = track.querySelectorAll(".face").length;
      if (total < 2) return;
      const real = total - 1; // last face is a clone of face 0
      let idx = 0;
      let hovered = false;
      tile.addEventListener("pointerenter", () => { hovered = true; });
      tile.addEventListener("pointerleave", () => { hovered = false; });

      const nextDelay = (first = false) => (first ? 2200 + Math.random() * 3200 : 3800 + Math.random() * 5200);
      const step = () => {
        if (!hovered && !document.hidden) {
          idx += 1;
          track.style.transition = "transform 0.65s cubic-bezier(0.1, 0.9, 0.2, 1)";
          track.style.transform = `translateY(-${idx * 100}%)`;
          if (idx >= real) {
            setTimeout(() => {
              track.style.transition = "none";
              idx = 0;
              track.style.transform = "translateY(0)";
            }, 680);
          }
        }
        setTimeout(step, nextDelay(false));
      };
      setTimeout(step, nextDelay(true));
    });
  }

  // Downloads center: instant filter by category, contestId, and keyword
  const dlRoot = document.querySelector("[data-dl-root]");
  if (dlRoot) {
    const search = document.getElementById("dl-search");
    const countEl = document.getElementById("dl-count");
    const emptyEl = document.getElementById("dl-empty");
    const groups = [...document.querySelectorAll(".dl-group")];
    const items = [...document.querySelectorAll(".dl-item")];
    const catBtns = [...dlRoot.querySelectorAll("[data-cat]")];
    const contestBtns = [...dlRoot.querySelectorAll("[data-contest]")];
    let cat = catBtns.find((b) => b.classList.contains("current"))?.dataset.cat ?? "";
    let contest = contestBtns.find((b) => b.classList.contains("current"))?.dataset.contest ?? "";

    const apply = (syncUrl = true) => {
      const q = (search?.value ?? "").trim().toLowerCase();
      let shown = 0;
      for (const it of items) {
        const ok =
          (!cat || it.dataset.cat === cat) &&
          (!contest || it.dataset.contest === contest) &&
          (!q || (it.dataset.hay ?? "").includes(q));
        it.hidden = !ok;
        if (ok) shown++;
      }
      for (const g of groups) {
        g.hidden = !g.querySelector(".dl-item:not([hidden])");
      }
      if (countEl) countEl.textContent = `共 ${shown} 项`;
      if (emptyEl) emptyEl.hidden = shown > 0;
      if (syncUrl) {
        const u = new URL(location.href);
        cat ? u.searchParams.set("cat", cat) : u.searchParams.delete("cat");
        contest ? u.searchParams.set("contest", contest) : u.searchParams.delete("contest");
        q ? u.searchParams.set("q", q) : u.searchParams.delete("q");
        history.replaceState(null, "", u);
      }
    };

    catBtns.forEach((b) =>
      b.addEventListener("click", () => {
        cat = b.dataset.cat ?? "";
        catBtns.forEach((x) => x.classList.toggle("current", x === b));
        apply();
      }),
    );
    contestBtns.forEach((b) =>
      b.addEventListener("click", () => {
        contest = b.dataset.contest ?? "";
        contestBtns.forEach((x) => x.classList.toggle("current", x === b));
        apply();
      }),
    );
    search?.addEventListener("input", () => apply());
    apply(false);
  }

  // Join page: assemble email client-side (anti-scraper) + copy buttons
  const mailBox = document.querySelector("[data-mail-u]");
  if (mailBox) {
    const email = `${mailBox.dataset.mailU}@${mailBox.dataset.mailD}`;
    const sub = mailBox.dataset.mailSub ?? "";
    const tpl = document.getElementById("join-tpl")?.textContent ?? "";
    const addrEl = document.getElementById("join-email-text");
    const mailtoEl = document.getElementById("join-mailto");
    if (addrEl) addrEl.textContent = email;
    if (mailtoEl) {
      mailtoEl.href = `mailto:${email}?subject=${encodeURIComponent(sub)}&body=${encodeURIComponent(tpl)}`;
    }
    const wireCopy = (id, text) => {
      const btn = document.getElementById(id);
      btn?.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(text);
          const orig = btn.textContent;
          btn.textContent = "已复制 ✓";
          setTimeout(() => { btn.textContent = orig; }, 1600);
        } catch {}
      });
    };
    wireCopy("join-copy-mail", email);
    wireCopy("join-copy-tpl", tpl);
  }
})();
