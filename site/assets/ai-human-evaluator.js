(function () {
  'use strict';

  var DAYS_PER_MONTH = 21.7;
  var WEEKS_PER_MONTH = 4.33;
  var usd0 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  var usd2 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
  var int0 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

  function $(id) { return document.getElementById(id); }
  function num(id) {
    var value = parseFloat($(id).value);
    return Number.isFinite(value) ? value : 0;
  }
  function money0(value) { return usd0.format(Math.abs(value) < 0.5 ? 0 : value); }
  function money2(value) { return usd2.format(value); }
  function signed(value) { return (value < 0 ? '−' : '+') + money0(Math.abs(value)); }

  function monthlyTasks() {
    var volume = Math.max(0, num('volume'));
    var unit = $('volumeUnit').value;
    if (unit === 'day') return volume * DAYS_PER_MONTH;
    if (unit === 'week') return volume * WEEKS_PER_MONTH;
    return volume;
  }

  function calculate() {
    var tasks = monthlyTasks();
    var minutes = Math.max(0, num('minutes'));
    var hourly = Math.max(0, num('hourly'));
    var people = Math.max(1, num('people'));
    var automation = Math.min(100, Math.max(0, num('automation')));
    var aiCost = Math.max(0, num('aiCost'));
    var platform = Math.max(0, num('platform'));
    var setup = Math.max(0, num('setup'));
    var review = Math.max(0, num('review'));
    var horizon = parseInt($('horizon').value, 10) === 36 ? 36 : (parseInt($('horizon').value, 10) === 24 ? 24 : 12);

    var aiTasks = tasks * automation / 100;
    var humanTasks = tasks - aiTasks;
    var humanMonthly = tasks * minutes / 60 * people * hourly;
    var exceptionMonthly = humanTasks * minutes / 60 * people * hourly;
    var usageMonthly = aiTasks * aiCost;
    var reviewMonthly = aiTasks * review / 60 * hourly;
    var aiMonthly = exceptionMonthly + usageMonthly + reviewMonthly + platform;
    var humanTotal = humanMonthly * horizon;
    var aiTotal = aiMonthly * horizon + setup;
    var difference = humanMonthly - aiMonthly;
    var totalDifference = humanTotal - aiTotal;

    $('monthlyVolume').textContent = int0.format(Math.round(tasks));
    $('humanMonthly').textContent = money0(humanMonthly);
    $('usageMonthly').textContent = money2(usageMonthly);
    $('exceptionMonthly').textContent = money0(exceptionMonthly);
    $('reviewMonthly').textContent = money2(reviewMonthly);
    $('platformMonthly').textContent = money2(platform);
    $('aiMonthly').textContent = money0(aiMonthly);
    $('setupTotal').textContent = money0(setup);
    $('monthlyDifference').textContent = signed(difference);

    $('humanTotal').textContent = money0(humanTotal);
    $('aiTotal').textContent = money0(aiTotal);
    $('humanTotalSub').textContent = 'Over ' + horizon + ' months, no setup';
    $('aiTotalSub').textContent = 'Over ' + horizon + ' months, including setup';

    var net = $('netBox');
    if (totalDifference >= 0) {
      net.classList.remove('added');
      $('netLabel').textContent = 'Estimated savings over ' + horizon + ' months';
      $('netAmount').textContent = money0(totalDifference);
      $('netCaption').textContent = humanTotal > 0
        ? 'AI-assisted work is about ' + Math.round(totalDifference / humanTotal * 100) + '% below the all-human estimate.'
        : 'Add a task volume to compare the two approaches.';
    } else {
      net.classList.add('added');
      $('netLabel').textContent = 'Estimated added cost over ' + horizon + ' months';
      $('netAmount').textContent = money0(Math.abs(totalDifference));
      $('netCaption').textContent = humanTotal > 0
        ? 'AI-assisted work is about ' + Math.round(Math.abs(totalDifference) / humanTotal * 100) + '% above the all-human estimate.'
        : 'Add a task volume to compare the two approaches.';
    }

    var breakValue = 'Not recovered';
    var breakNote = 'At these settings the AI-assisted monthly cost is not lower, so setup is not recovered.';
    if (setup < 1 && difference > 0) {
      breakValue = 'Immediate';
      breakNote = 'There is no setup cost and the AI-assisted monthly cost is already lower.';
    } else if (setup >= 1 && difference > 0) {
      var months = Math.ceil(setup / difference);
      if (months <= horizon) {
        breakValue = 'Month ' + months;
        breakNote = 'Setup is recovered during month ' + months + ' at the current monthly difference.';
      } else {
        breakValue = 'After ' + horizon + ' months';
        breakNote = 'At this setup cost, payback falls outside the selected ' + horizon + '-month horizon.';
      }
    } else if (setup < 1 && Math.abs(difference) < 0.005) {
      breakValue = 'Even';
      breakNote = 'The monthly costs are about the same, with no setup to recover.';
    }
    $('breakValue').textContent = breakValue;
    $('breakNote').textContent = breakNote;

    $('breakdownHorizon').textContent = horizon + '-month total';
    $('chartCaption').textContent = 'Cumulative estimated cost over ' + horizon + ' months.';
    drawChart(horizon, humanMonthly, aiMonthly, setup, difference);

    return {
      tasks: tasks,
      horizon: horizon,
      humanMonthly: humanMonthly,
      aiMonthly: aiMonthly,
      humanTotal: humanTotal,
      aiTotal: aiTotal,
      difference: difference,
      totalDifference: totalDifference,
      setup: setup
    };
  }

  function drawChart(horizon, humanMonthly, aiMonthly, setup, monthlyDifference) {
    var svg = $('costChart');
    if (!svg) return;

    var W = 600, H = 232, L = 54, R = 12, T = 14, B = 30;
    var maxValue = Math.max(humanMonthly * horizon, aiMonthly * horizon + setup, 1);
    var step = Math.pow(10, Math.floor(Math.log10(maxValue))) / 2;
    while (maxValue / step > 4) step *= 2;
    var top = Math.ceil(maxValue / step) * step;

    function x(m) { return L + (m / horizon) * (W - L - R); }
    function y(v) { return T + (1 - v / top) * (H - T - B); }

    var parts = [];
    parts.push('<rect x="0" y="0" width="' + W + '" height="' + H + '" fill="none"/>');

    for (var i = 0; i <= 4; i++) {
      var value = top * i / 4;
      var yy = y(value);
      parts.push('<line class="ahe-grid" x1="' + L + '" y1="' + yy.toFixed(1) + '" x2="' + (W - R) + '" y2="' + yy.toFixed(1) + '"/>');
      parts.push('<text x="' + (L - 8) + '" y="' + (yy + 4).toFixed(1) + '" text-anchor="end">' + shortMoney(value) + '</text>');
    }

    parts.push('<line class="ahe-axis" x1="' + L + '" y1="' + (H - B) + '" x2="' + (W - R) + '" y2="' + (H - B) + '"/>');
    parts.push('<text x="' + L + '" y="' + (H - 8) + '" text-anchor="middle">0</text>');
    parts.push('<text x="' + x(horizon / 2) + '" y="' + (H - 8) + '" text-anchor="middle">' + Math.round(horizon / 2) + ' mo</text>');
    parts.push('<text x="' + (W - R) + '" y="' + (H - 8) + '" text-anchor="end">' + horizon + ' mo</text>');

    var humanPath = [];
    var aiPath = [];
    for (var m = 0; m <= horizon; m++) {
      humanPath.push((m === 0 ? 'M' : 'L') + x(m).toFixed(1) + ' ' + y(humanMonthly * m).toFixed(1));
      aiPath.push((m === 0 ? 'M' : 'L') + x(m).toFixed(1) + ' ' + y(setup + aiMonthly * m).toFixed(1));
    }
    parts.push('<path class="ahe-human" d="' + humanPath.join(' ') + '"/>');
    parts.push('<path class="ahe-ai" d="' + aiPath.join(' ') + '"/>');

    if (monthlyDifference > 0 && setup > 0) {
      var breakMonth = setup / monthlyDifference;
      if (breakMonth > 0 && breakMonth <= horizon) {
        var bx = x(breakMonth);
        parts.push('<line class="ahe-cross" x1="' + bx.toFixed(1) + '" y1="' + T + '" x2="' + bx.toFixed(1) + '" y2="' + (H - B) + '"/>');
        var labelX = Math.min(bx + 6, W - R - 70);
        parts.push('<text class="ahe-cross-label" x="' + labelX.toFixed(1) + '" y="' + (T + 10) + '">Break-even</text>');
      }
    }

    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    svg.innerHTML = parts.join('');
  }

  function shortMoney(value) {
    if (value >= 1000000) return '$' + (value / 1000000).toFixed(value >= 10000000 ? 0 : 1) + 'M';
    if (value >= 1000) return '$' + (value / 1000).toFixed(value >= 10000 ? 0 : 1) + 'k';
    return '$' + Math.round(value);
  }

  function syncLabels() {
    $('automationOut').textContent = num('automation') + '%';
    $('reviewOut').textContent = num('review') + ' min';
  }

  function update() {
    syncLabels();
    calculate();
  }

  var form = $('aheForm');
  if (form) {
    form.addEventListener('input', update);
    form.addEventListener('change', update);
    form.addEventListener('submit', function (event) { event.preventDefault(); update(); });
  }

  var reset = $('resetBtn');
  if (reset) {
    reset.addEventListener('click', function () {
      form.reset();
      $('taskName').value = '';
      update();
      $('status').textContent = 'Inputs reset to the starting example.';
    });
  }

  var example = $('exampleBtn');
  if (example) {
    example.addEventListener('click', function () {
      $('taskName').value = 'Support ticket triage';
      $('volume').value = '2000';
      $('volumeUnit').value = 'month';
      $('minutes').value = '8';
      $('hourly').value = '32';
      $('people').value = '1';
      $('automation').value = '80';
      $('aiCost').value = '0.04';
      $('platform').value = '50';
      $('setup').value = '4000';
      $('review').value = '0';
      $('horizon').value = '12';
      update();
      $('status').textContent = 'Example loaded: 2,000 support tasks a month, 80% AI-assisted.';
    });
  }

  var pdf = $('downloadBtn');
  if (pdf) {
    pdf.addEventListener('click', function () {
      $('status').textContent = 'Use the print dialog to print this estimate or save it as a PDF.';
      window.print();
    });
  }

  var emailForm = $('emailForm');
  if (emailForm) {
    emailForm.addEventListener('submit', function (event) {
      event.preventDefault();
      var address = $('emailTo').value.trim();
      var result = calculate();
      if (!address) {
        $('status').textContent = 'Enter an email address first.';
        $('emailTo').focus();
        return;
      }
      var task = $('taskName').value.trim() || 'Task';
      var subject = 'AI Human Evaluator estimate: ' + task;
      var body = [
        'AI Human Evaluator — cost comparison',
        '',
        'Task: ' + task,
        'Monthly task volume: ' + int0.format(Math.round(result.tasks)),
        'Horizon: ' + result.horizon + ' months',
        '',
        'All-human estimate: ' + money0(result.humanTotal),
        'AI-assisted estimate: ' + money0(result.aiTotal),
        'Monthly difference: ' + signed(result.difference) + ' (human minus AI)',
        '',
        'This is a planning estimate, not a quote. Taxes, implementation delays and other costs are not included.',
        'https://aeogeosearch.com/ai-human-evaluator/'
      ].join('\n');
      window.location.href = 'mailto:' + encodeURIComponent(address) + '?subject=' + encodeURIComponent(subject) + '&body=' + encodeURIComponent(body);
      $('status').textContent = 'Opening your email app with the estimate.';
    });
  }

  update();
})();
