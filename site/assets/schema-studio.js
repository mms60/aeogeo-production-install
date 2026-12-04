/*
 * Plain-language business knowledge graph for /ai-visibility-schema-studio.
 * Illustrative demo data only. No network calls, no dependencies.
 */
(function () {
  "use strict";

  var SVG_NS = "http://www.w3.org/2000/svg";

  var NODES = [
    {
      id: "org",
      name: "Example Client Brand",
      type: "Your business",
      tone: "business",
      description: "This is the main business entity. Everything else on this page hangs off it.",
      connections: [
        "Official website",
        "Google Business Profile",
        "LinkedIn company profile",
        "Business services",
        "Business founder"
      ],
      why: "These connections help search engines understand which online profiles and services belong to your business."
    },
    {
      id: "local",
      name: "Dallas Office",
      type: "Business location",
      tone: "location",
      description: "One physical location that belongs to the business.",
      connections: ["Verified address", "Google Business Profile", "Parent business record"],
      why: "Linking each office to the main business record helps search engines treat your locations as one company instead of separate ones."
    },
    {
      id: "service",
      name: "Our Services",
      type: "Business services",
      tone: "service",
      description: "The services your business offers, described as their own entries.",
      connections: ["Service name", "Service page", "Parent business record"],
      why: "Naming each service clearly makes it easier for search engines to understand what you do, not just who you are."
    },
    {
      id: "person",
      name: "Founder",
      type: "Business owner",
      tone: "person",
      description: "A person behind the business, linked to it by name and role.",
      connections: ["Name and job title", "Public profile", "Parent business record"],
      why: "Linking the founder to the business and to a profile you control can help search systems confirm who is behind the company."
    },
    {
      id: "linkedin",
      name: "LinkedIn Profile",
      type: "Business profile",
      tone: "profile",
      description: "An external profile that represents the same business you own.",
      connections: ["LinkedIn company page", "Parent business record"],
      why: "Declaring the profile as the same business helps search engines connect it to your one record instead of guessing from the name."
    },
    {
      id: "website",
      name: "Website",
      type: "Official website",
      tone: "website",
      description: "The main website that represents the business online.",
      connections: ["Homepage address", "Parent business record"],
      why: "Declaring the official website gives search engines one address to attach to your business record."
    }
  ];

  var EDGES = [
    { from: "org", to: "local" },
    { from: "org", to: "service" },
    { from: "org", to: "person" },
    { from: "org", to: "linkedin" },
    { from: "org", to: "website" }
  ];

  var POSITIONS_WIDE = {
    local: { x: 50, y: 12 },
    service: { x: 16, y: 44 },
    org: { x: 50, y: 46 },
    person: { x: 84, y: 40 },
    linkedin: { x: 26, y: 84 },
    website: { x: 68, y: 82 }
  };

  var POSITIONS_NARROW = {
    local: { x: 50, y: 9 },
    org: { x: 50, y: 33 },
    service: { x: 26, y: 58 },
    person: { x: 76, y: 58 },
    website: { x: 26, y: 85 },
    linkedin: { x: 76, y: 85 }
  };

  var ICONS = {
    business: '<path d="M4 21V6a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v15"></path><path d="M15 10h4a2 2 0 0 1 2 2v9M2 21h20"></path>',
    location: '<path d="M12 21s7-5.4 7-11a7 7 0 1 0-14 0c0 5.6 7 11 7 11Z"></path><circle cx="12" cy="10" r="2.6"></circle>',
    service: '<circle cx="12" cy="12" r="3.2"></circle><path d="M12 2.6v2.6M12 18.8v2.6M2.6 12h2.6M18.8 12h2.6"></path>',
    person: '<circle cx="9" cy="8" r="3.2"></circle><path d="M3.4 20a5.6 5.6 0 0 1 11.2 0M16 5.2a3.2 3.2 0 0 1 0 6"></path>',
    profile: '<path d="M10.2 13.8a4 4 0 0 0 5.7 0l2.2-2.2a4 4 0 1 0-5.7-5.7l-1.1 1.1"></path><path d="M13.8 10.2a4 4 0 0 0-5.7 0l-2.2 2.2a4 4 0 1 0 5.7 5.7l1.1-1.1"></path>',
    website: '<circle cx="12" cy="12" r="9"></circle><path d="M3 12h18M12 3c2.6 3 2.6 15 0 18M12 3c-2.6 3-2.6 15 0 18"></path>'
  };

  var SCHEMA = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Organization",
        "@id": "https://examplebrand.com/#organization",
        name: "Example Client Brand",
        url: "https://examplebrand.com/",
        logo: {
          "@type": "ImageObject",
          "@id": "https://examplebrand.com/#logo",
          url: "https://examplebrand.com/assets/logo.png"
        },
        founder: { "@id": "https://examplebrand.com/#founder" },
        subOrganization: { "@id": "https://examplebrand.com/locations/dallas/#localbusiness" },
        sameAs: [
          "https://www.linkedin.com/company/example-brand",
          "https://g.page/r/example-brand-dallas"
        ]
      },
      {
        "@type": "ProfessionalService",
        "@id": "https://examplebrand.com/locations/dallas/#localbusiness",
        name: "Example Client Brand, Dallas",
        parentOrganization: { "@id": "https://examplebrand.com/#organization" },
        address: {
          "@type": "PostalAddress",
          streetAddress: "2100 Ross Ave, Suite 400",
          addressLocality: "Dallas",
          addressRegion: "TX",
          postalCode: "75201",
          addressCountry: "US"
        }
      },
      {
        "@type": "Service",
        "@id": "https://examplebrand.com/services/entity-booster/#service",
        name: "AI Search & Entity Optimization",
        provider: { "@id": "https://examplebrand.com/#organization" },
        availableAtOrFrom: { "@id": "https://examplebrand.com/locations/dallas/#localbusiness" }
      },
      {
        "@type": "Person",
        "@id": "https://examplebrand.com/#founder",
        name: "Jordan Vance",
        jobTitle: "Founder",
        worksFor: { "@id": "https://examplebrand.com/#organization" }
      }
    ]
  };

  var schemaText = JSON.stringify(SCHEMA, null, 2);
  var state = { selected: "org" };

  function nodeById(id) {
    for (var i = 0; i < NODES.length; i += 1) {
      if (NODES[i].id === id) return NODES[i];
    }
    return null;
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function icon(tone) {
    var svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.8");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    svg.innerHTML = ICONS[tone] || ICONS.business;
    return svg;
  }

  function renderGraph() {
    var graph = document.getElementById("ss-graph");
    var svg = document.getElementById("ss-edges");
    var layer = document.getElementById("ss-nodes");
    if (!graph || !svg || !layer) return;

    var width = graph.clientWidth;
    var height = graph.clientHeight;
    var narrow = width < 520;
    var positions = narrow ? POSITIONS_NARROW : POSITIONS_WIDE;

    svg.replaceChildren();
    layer.replaceChildren();

    EDGES.forEach(function (edge) {
      var from = positions[edge.from];
      var to = positions[edge.to];
      if (!from || !to) return;

      var line = document.createElementNS(SVG_NS, "line");
      line.setAttribute("x1", (from.x / 100) * width);
      line.setAttribute("y1", (from.y / 100) * height);
      line.setAttribute("x2", (to.x / 100) * width);
      line.setAttribute("y2", (to.y / 100) * height);
      line.setAttribute(
        "class",
        "ss-edge" + (edge.from === state.selected || edge.to === state.selected ? " is-active" : "")
      );
      svg.appendChild(line);
    });

    NODES.forEach(function (node) {
      var position = positions[node.id];
      if (!position) return;

      var button = el("button", "ss-node is-" + node.tone);
      button.type = "button";
      button.style.left = position.x + "%";
      button.style.top = position.y + "%";
      button.setAttribute("aria-pressed", String(node.id === state.selected));
      button.setAttribute("aria-label", node.name + ", " + node.type);

      var head = el("span", "ss-node-head");
      head.appendChild(icon(node.tone));
      var name = el("span", "ss-node-name", node.name);
      head.appendChild(name);

      button.appendChild(head);
      button.appendChild(el("span", "ss-node-type", node.type));
      button.addEventListener("click", function () {
        select(node.id);
      });
      layer.appendChild(button);
    });
  }

  function renderInspector() {
    var host = document.getElementById("ss-inspector");
    var node = nodeById(state.selected);
    if (!host || !node) return;

    host.replaceChildren();

    var head = el("div", "ss-inspector-head");
    head.appendChild(el("span", "ss-kicker", node.type));
    var name = el("h3", "ss-inspector-name", node.name);
    head.appendChild(name);
    host.appendChild(head);
    host.appendChild(el("p", "ss-inspector-why", node.description));

    var cols = el("div", "ss-inspector-cols");

    var left = el("div");
    left.appendChild(el("p", "ss-kicker", "Connected information"));
    var list = el("ul", "ss-check");
    node.connections.forEach(function (item) {
      list.appendChild(el("li", null, item));
    });
    left.appendChild(list);

    var right = el("div");
    right.appendChild(el("p", "ss-kicker", "Why this matters"));
    right.appendChild(el("p", "ss-inspector-why", node.why));

    cols.appendChild(left);
    cols.appendChild(right);
    host.appendChild(cols);
  }

  function select(id) {
    state.selected = id;
    renderGraph();
    renderInspector();
  }

  function setTab(id) {
    var tabs = document.querySelectorAll(".ss-tab");
    if (!tabs.length) return;

    Array.prototype.forEach.call(tabs, function (tab) {
      var selected = tab.id === "ss-tab-" + id;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      var panel = document.getElementById("ss-panel-" + tab.id.replace("ss-tab-", ""));
      if (panel) panel.hidden = !selected;
    });
  }

  function copySchema(button) {
    var original = button.getAttribute("data-label") || button.textContent.trim();
    button.setAttribute("data-label", original);

    function done() {
      button.textContent = "Copied";
      window.setTimeout(function () {
        button.textContent = original;
      }, 1600);
    }

    function fallback() {
      var helper = document.createElement("textarea");
      helper.value = schemaText;
      helper.style.position = "fixed";
      helper.style.opacity = "0";
      document.body.appendChild(helper);
      helper.select();
      try {
        document.execCommand("copy");
        done();
      } catch (error) {
        /* Clipboard access is unavailable; leave the button unchanged. */
      }
      helper.remove();
    }

    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(schemaText).then(done).catch(fallback);
    } else {
      fallback();
    }
  }

  function downloadSchema() {
    var blob = new Blob([schemaText], { type: "application/ld+json" });
    var url = URL.createObjectURL(blob);
    var link = document.createElement("a");
    link.href = url;
    link.download = "example-business-schema.json";
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 1000);
  }

  function openExplain() {
    var modal = document.getElementById("ss-explain");
    if (!modal) return;
    modal.hidden = false;
    document.documentElement.style.overflow = "hidden";
    var close = modal.querySelector("[data-ss-close]");
    if (close) close.focus();
  }

  function closeExplain() {
    var modal = document.getElementById("ss-explain");
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    document.documentElement.style.overflow = "";
  }

  function init() {
    var graph = document.getElementById("ss-graph");
    if (!graph) return;

    var json = document.getElementById("ss-json");
    var advJson = document.getElementById("ss-adv-json");
    if (json) json.textContent = schemaText;
    if (advJson) advJson.textContent = schemaText;

    document.querySelectorAll(".ss-tab").forEach(function (tab) {
      tab.addEventListener("click", function () {
        setTab(tab.id.replace("ss-tab-", ""));
      });
      tab.addEventListener("keydown", function (event) {
        var tabs = Array.prototype.slice.call(document.querySelectorAll(".ss-tab"));
        var index = tabs.indexOf(tab);
        if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
          event.preventDefault();
          var next = tabs[(index + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
          next.focus();
          setTab(next.id.replace("ss-tab-", ""));
        }
      });
    });

    var copyButton = document.querySelector("[data-ss-copy]");
    if (copyButton) {
      copyButton.addEventListener("click", function () {
        copySchema(copyButton);
      });
    }

    var downloadButton = document.querySelector("[data-ss-download]");
    if (downloadButton) downloadButton.addEventListener("click", downloadSchema);

    var showJson = document.querySelector("[data-ss-showjson]");
    var codeWrap = document.getElementById("ss-code-wrap");
    if (showJson && codeWrap) {
      showJson.addEventListener("click", function () {
        var open = codeWrap.hidden;
        codeWrap.hidden = !open;
        showJson.setAttribute("aria-expanded", String(open));
        showJson.lastChild.textContent = open ? " Hide JSON-LD Code" : " Show JSON-LD Code";
      });
    }

    var advButton = document.querySelector("[data-ss-adv]");
    var advPanel = document.getElementById("ss-adv-panel");
    if (advButton && advPanel) {
      advButton.addEventListener("click", function () {
        var open = advPanel.hidden;
        advPanel.hidden = !open;
        advButton.setAttribute("aria-expanded", String(open));
        advButton.textContent = open ? "Hide Details" : "Show Details";
      });
    }

    document.querySelectorAll("[data-ss-node]").forEach(function (button) {
      button.addEventListener("click", function () {
        select(button.getAttribute("data-ss-node"));
        graph.scrollIntoView({ block: "center", behavior: "smooth" });
      });
    });

    var scrollGraph = document.querySelector("[data-ss-scroll-graph]");
    if (scrollGraph) {
      scrollGraph.addEventListener("click", function () {
        graph.scrollIntoView({ block: "center", behavior: "smooth" });
      });
    }

    var explain = document.querySelector("[data-ss-explain]");
    if (explain) explain.addEventListener("click", openExplain);

    document.querySelectorAll("[data-ss-close]").forEach(function (button) {
      button.addEventListener("click", closeExplain);
    });

    var modal = document.getElementById("ss-explain");
    if (modal) {
      modal.addEventListener("click", function (event) {
        if (event.target === modal) closeExplain();
      });
    }

    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape") closeExplain();
    });

    renderGraph();
    renderInspector();

    if ("ResizeObserver" in window) {
      var frame = 0;
      new ResizeObserver(function () {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(renderGraph);
      }).observe(graph);
    } else {
      window.addEventListener("resize", renderGraph);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
