const express = require('express');

function sendCachedIcon(req, res, cachedIcon) {
  if (req.headers['if-none-match'] && req.headers['if-none-match'] === cachedIcon.etag) {
    res.status(304).end();
    return;
  }

  res.set('Cache-Control', 'private, max-age=604800');
  if (cachedIcon.etag) res.set('ETag', cachedIcon.etag);
  res.type(cachedIcon.contentType);
  res.sendFile(cachedIcon.filePath);
}

function parseEntityId(value) {
  const id = Number.parseInt(value, 10);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function getEntityVersion(entity) {
  return Number.parseInt(entity?.iconVersion, 10) || 1;
}

function createIdleRefreshStatus() {
  return {
    state: 'idle',
    startedAt: null,
    finishedAt: null,
    total: 0,
    completed: 0,
    failed: 0
  };
}

function serializeRefreshTask(task) {
  if (!task) return createIdleRefreshStatus();
  return {
    state: task.state,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
    total: task.total,
    completed: task.completed,
    failed: task.failed
  };
}

function yieldToEventLoop() {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

function isSameOriginEventRequest(req) {
  return describeEventOriginError(req) === '';
}

function describeEventOriginError(req) {
  const fetchSite = String(req.get('sec-fetch-site') || '').toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return `请求来源无效：Sec-Fetch-Site 是 ${fetchSite}，需要 same-origin`;
  }

  const origin = req.get('origin');
  if (!origin) return '';
  const expected = `${req.protocol}://${req.get('host')}`;
  let actual = '';
  try {
    actual = new URL(origin).origin;
  } catch {
    const text = String(origin).trim();
    const shown = text.length > 120 ? `${text.slice(0, 117)}...` : text;
    return `请求来源无效：Origin 不是合法网址（${shown}），当前站点是 ${expected}`;
  }
  if (actual === new URL(expected).origin) return '';
  return `请求来源无效：Origin 是 ${actual}，当前站点是 ${expected}`;
}

function createIconsRouter(deps) {
  const { auth, config, iconService, stores, iconEventHub } = deps;
  const router = express.Router();
  let refreshTask = null;

  async function runRefreshTask(task, tasks) {
    const CONCURRENCY_LIMIT = 5;

    try {
      for (let i = 0; i < tasks.length; i += CONCURRENCY_LIMIT) {
        const batch = tasks.slice(i, i + CONCURRENCY_LIMIT);
        const batchResults = await Promise.allSettled(batch.map((fn) => fn()));
        for (const result of batchResults) {
          if (result.status === 'fulfilled') {
            task.completed += 1;
          } else {
            task.failed += 1;
          }
        }
        await yieldToEventLoop();
      }

      task.state = task.failed > 0 ? 'failed' : 'completed';
    } catch (error) {
      task.state = 'failed';
      task.error = error.message;
      console.warn('Failed to refresh icon cache:', error.message);
    } finally {
      task.finishedAt = new Date().toISOString();
    }
  }

  function startRefreshTask(tasks) {
    refreshTask = {
      state: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      total: tasks.length,
      completed: 0,
      failed: 0
    };

    setImmediate(() => {
      runRefreshTask(refreshTask, tasks).catch((error) => {
        refreshTask.state = 'failed';
        refreshTask.error = error.message;
        refreshTask.finishedAt = new Date().toISOString();
        console.warn('Failed to refresh icon cache:', error.message);
      });
    });

    return refreshTask;
  }

  function getLink(req, res) {
    const id = parseEntityId(req.params.id);
    if (!id) {
      res.status(404).json({ error: '链接不存在' });
      return null;
    }

    const link = stores.links.findById(id);
    if (!link) {
      res.status(404).json({ error: '链接不存在' });
      return null;
    }
    return link;
  }

  function getSearchEngine(req, res) {
    const id = parseEntityId(req.params.id);
    if (!id) {
      res.status(404).json({ error: '搜索引擎不存在' });
      return null;
    }

    const engine = stores.searchEngines.findById(id);
    if (!engine) {
      res.status(404).json({ error: '搜索引擎不存在' });
      return null;
    }
    return engine;
  }

  async function sendEntityIconFile(req, res, entityType, entity) {
    const requestedVersion = Number.parseInt(req.query.v, 10) || getEntityVersion(entity);
    if (requestedVersion !== getEntityVersion(entity)) {
      res.status(404).end();
      return;
    }

    const cachedIcon = await iconService.findCachedEntityIcon(entityType, entity.id, requestedVersion);
    if (!cachedIcon) {
      res.status(404).end();
      return;
    }

    sendCachedIcon(req, res, cachedIcon);
  }

  router.get('/icons/links/:id/file', auth.requireAuth, async (req, res) => {
    const link = getLink(req, res);
    if (!link) return;

    try {
      await sendEntityIconFile(req, res, 'links', link);
    } catch (error) {
      console.warn('Failed to load link icon:', error.message);
      res.status(404).end();
    }
  });

  router.get('/icons/links/:id/status', auth.requireAuth, async (req, res) => {
    const link = getLink(req, res);
    if (!link) return;

    res.json(await iconService.getEntityIconStatus('links', link));
  });

  async function sendEnsureIconResponse(res, ensureResult) {
    if (ensureResult?.notFound) {
      res.status(404).json({ error: '图标不存在' });
      return;
    }

    const status = ensureResult?.status || ensureResult;
    res.status(status?.status === 'pending' ? 202 : 200).json(status);
  }

  router.post('/icons/links/:id/resolve', auth.requireAuth, async (req, res) => {
    const link = getLink(req, res);
    if (!link) return;

    try {
      if (typeof iconService.ensureLinkIcon === 'function') {
        await sendEnsureIconResponse(res, await iconService.ensureLinkIcon(link));
        return;
      }

      res.json(await iconService.resolveLinkIcon(link));
    } catch (error) {
      console.warn('Failed to resolve link icon:', error.message);
      res.json(await iconService.getEntityIconStatus('links', link));
    }
  });

  router.delete('/icons/links/:id', auth.requireAuth, async (req, res) => {
    const link = getLink(req, res);
    if (!link) return;

    try {
      await iconService.deleteEntityIcon('links', link.id);
      res.json(await iconService.getEntityIconStatus('links', link));
    } catch (error) {
      console.warn('Failed to delete link icon:', error.message);
      res.status(500).json({ error: '删除图标缓存失败' });
    }
  });

  router.post('/icons/links/:id/refresh', auth.requireAuth, async (req, res) => {
    const link = getLink(req, res);
    if (!link) return;
    if (link.linkType === 'email' || link.iconMode === 'none') {
      res.status(400).json({ error: '该链接没有可更新的图标' });
      return;
    }

    try {
      const status = await iconService.refreshLinkIcon(link);
      if (!status) {
        res.status(404).json({ error: '链接不存在' });
        return;
      }
      const payload = stores.links.getResponse();
      const decorated = typeof iconService.decorateLinksResponse === 'function'
        ? await iconService.decorateLinksResponse(payload)
        : payload;
      res.json({
        ...decorated,
        iconStatus: status.status || '',
        iconFileUrl: status.fileUrl || ''
      });
    } catch (error) {
      console.warn('Failed to refresh link icon:', error.message);
      res.status(500).json({ error: '更新图标失败' });
    }
  });

  router.get('/icons/search-engines/:id/file', auth.requireAuth, async (req, res) => {
    const engine = getSearchEngine(req, res);
    if (!engine) return;

    try {
      await sendEntityIconFile(req, res, 'search-engines', engine);
    } catch (error) {
      console.warn('Failed to load search engine icon:', error.message);
      res.status(404).end();
    }
  });

  router.get('/icons/search-engines/:id/status', auth.requireAuth, async (req, res) => {
    const engine = getSearchEngine(req, res);
    if (!engine) return;

    res.json(await iconService.getEntityIconStatus('search-engines', engine));
  });

  router.post('/icons/search-engines/:id/resolve', auth.requireAuth, async (req, res) => {
    const engine = getSearchEngine(req, res);
    if (!engine) return;

    try {
      if (typeof iconService.ensureSearchEngineIcon === 'function') {
        await sendEnsureIconResponse(res, await iconService.ensureSearchEngineIcon(engine));
        return;
      }

      res.json(await iconService.resolveSearchEngineIcon(engine));
    } catch (error) {
      console.warn('Failed to resolve search engine icon:', error.message);
      res.json(await iconService.getEntityIconStatus('search-engines', engine));
    }
  });

  router.delete('/icons/search-engines/:id', auth.requireAuth, async (req, res) => {
    const engine = getSearchEngine(req, res);
    if (!engine) return;

    try {
      await iconService.deleteEntityIcon('search-engines', engine.id);
      res.json(await iconService.getEntityIconStatus('search-engines', engine));
    } catch (error) {
      console.warn('Failed to delete search engine icon:', error.message);
      res.status(500).json({ error: '删除图标缓存失败' });
    }
  });

  router.post('/icons/refresh', auth.requireAuth, async (req, res) => {
    try {
      if (refreshTask?.state === 'running') {
        res.status(202).json({
          ok: true,
          refreshStatus: serializeRefreshTask(refreshTask),
          ...stores.links.getResponse(),
          engines: stores.searchEngines.get()
        });
        return;
      }

      await iconService.clearIconCache();
      const links = stores.links.bumpAllIconVersions();
      const engines = stores.searchEngines.bumpAllIconVersions();

      const visibleLinks = [
        ...links.links,
        ...links.projectLinks
      ].filter((link) => link.iconMode === 'server');

      const tasks = [
        ...visibleLinks.map((link) => () => iconService.resolveLinkIcon(link)),
        ...engines.map((engine) => () => iconService.resolveSearchEngineIcon(engine))
      ];

      const task = startRefreshTask(tasks);
      const decoratedLinks = typeof iconService.decorateLinksResponse === 'function'
        ? await iconService.decorateLinksResponse(links)
        : links;
      const decoratedEngines = typeof iconService.decorateSearchEngines === 'function'
        ? await iconService.decorateSearchEngines(engines)
        : engines;
      res.status(202).json({
        ok: true,
        refreshStatus: serializeRefreshTask(task),
        ...decoratedLinks,
        engines: decoratedEngines
      });
    } catch (error) {
      console.warn('Failed to refresh icon cache:', error.message);
      res.status(500).json({ error: '刷新图标缓存失败' });
    }
  });

  function isUnresolvedIcon(entity) {
    if (!entity || entity.iconMode === 'none' || entity.linkType === 'email') return false;
    const status = entity.iconStatus || 'empty';
    return status !== 'ready' && status !== 'miss' && status !== 'none';
  }

  function serializePendingIcon(entityType, entity, status) {
    return {
      entityType,
      id: entity.id,
      status: status.status,
      fileUrl: status.fileUrl || '',
      iconVersion: status.iconVersion || getEntityVersion(entity)
    };
  }

  function requestedIds(value) {
    const parts = Array.isArray(value) ? value : [value];
    const ids = [];
    const seen = new Set();
    for (const part of parts) {
      for (const piece of String(part ?? '').split(',')) {
        const id = parseEntityId(piece.trim());
        if (!id || seen.has(id)) continue;
        seen.add(id);
        ids.push(id);
      }
    }
    return ids;
  }

  function collectPendingEntities(query) {
    const hasLinkQuery = Object.prototype.hasOwnProperty.call(query, 'links');
    const hasEngineQuery = Object.prototype.hasOwnProperty.call(query, 'searchEngines');
    if (!hasLinkQuery && !hasEngineQuery) {
      return {
        websiteLinks: (stores.links.get('website') || []).filter(isUnresolvedIcon),
        projectLinks: (stores.links.get('project') || []).filter(isUnresolvedIcon),
        engines: (stores.searchEngines.get() || []).filter(isUnresolvedIcon)
      };
    }

    const websiteLinks = [];
    const projectLinks = [];
    if (hasLinkQuery) {
      for (const id of requestedIds(query.links)) {
        const link = stores.links.findById(id);
        if (!link) continue;
        if (link.linkType === 'project') projectLinks.push(link);
        else websiteLinks.push(link);
      }
    }

    const engines = [];
    if (hasEngineQuery) {
      for (const id of requestedIds(query.searchEngines)) {
        const engine = stores.searchEngines.findById(id);
        if (engine) engines.push(engine);
      }
    }

    return { websiteLinks, projectLinks, engines };
  }

  router.get('/icons/pending', auth.requireAuth, async (req, res) => {
    try {
      const { websiteLinks, projectLinks, engines } = collectPendingEntities(req.query || {});
      const prefetchLinks = websiteLinks.filter(isUnresolvedIcon);
      const prefetchProjects = projectLinks.filter(isUnresolvedIcon);
      const prefetchEngines = engines.filter(isUnresolvedIcon);

      if (config?.iconPrefetchOnRead !== false) {
        iconService.prefetchLinksResponse?.({ links: prefetchLinks, projectLinks: prefetchProjects });
        iconService.prefetchSearchEngines?.(prefetchEngines);
      }

      const icons = [];
      for (const link of [...websiteLinks, ...projectLinks]) {
        const status = await iconService.getEntityIconStatus('links', link);
        icons.push(serializePendingIcon('links', link, status));
      }
      for (const engine of engines) {
        const status = await iconService.getEntityIconStatus('search-engines', engine);
        icons.push(serializePendingIcon('search-engines', engine, status));
      }

      res.json({ icons });
    } catch (error) {
      console.warn('Failed to read pending icons:', error.message);
      res.status(500).json({ error: '读取待完成图标失败' });
    }
  });

  router.get('/icons/refresh/status', auth.requireAuth, (req, res) => {
    res.json(serializeRefreshTask(refreshTask));
  });

  router.get('/icons/events', auth.requireAuth, (req, res) => {
    if (!iconEventHub) {
      res.status(404).json({ error: '图标事件流不可用' });
      return;
    }

    const originError = describeEventOriginError(req);
    if (originError) {
      res.status(403).json({ error: originError });
      return;
    }

    const subscription = iconEventHub.subscribe({
      res,
      sessionId: req.sessionID,
      userId: req.session.userId
    });
    if (!subscription?.accepted) {
      res.status(429).json({ error: 'SSE 连接数已达上限' });
      return;
    }

    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'private, no-store, no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.vary('Cookie');
    res.flushHeaders?.();
    if (res.write(': connected\n\n') === false) {
      iconEventHub.unsubscribe(res);
      res.destroy?.();
      return;
    }
    req.on('close', () => iconEventHub.unsubscribe(res));
  });

  return router;
}

module.exports = {
  createIconsRouter,
  isSameOriginEventRequest,
  sendCachedIcon
};
