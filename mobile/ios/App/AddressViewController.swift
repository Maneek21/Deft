import UIKit

/// The first screen: which Deft server?
final class AddressViewController: UIViewController, UITextFieldDelegate {
    var onConnected: ((Origin) -> Void)?

    private let field = UITextField()
    private let problem = Make.label("", .subheadline, Colour.error)
    private lazy var button = Make.button(Text.continueLabel, primary: true) { [weak self] in self?.connect() }
    private var asking = false

    init(typed: String) {
        super.init(nibName: nil, bundle: nil)
        field.text = typed
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Colour.surface

        field.placeholder = Text.addressHint
        field.accessibilityLabel = Text.addressLabel
        field.accessibilityIdentifier = "address"
        field.font = .preferredFont(forTextStyle: .body)
        field.adjustsFontForContentSizeCategory = true
        field.textColor = Colour.text
        field.backgroundColor = Colour.field
        field.layer.cornerRadius = 12
        field.layer.borderWidth = 1
        field.leftView = UIView(frame: CGRect(x: 0, y: 0, width: 16, height: 1))
        field.leftViewMode = .always
        field.clearButtonMode = .whileEditing
        field.keyboardType = .URL
        field.autocapitalizationType = .none
        field.autocorrectionType = .no
        field.spellCheckingType = .no
        field.returnKeyType = .go
        field.delegate = self
        field.heightAnchor.constraint(greaterThanOrEqualToConstant: 52).isActive = true
        colourBorder()
        problem.isHidden = true
        problem.accessibilityIdentifier = "problem"

        let logo = UIStackView(arrangedSubviews: [Make.logo(), UIView()])
        let title = Make.label(Text.welcome, .title1, bold: true)
        title.accessibilityTraits = .header
        let stack = UIStackView(arrangedSubviews: [
            logo, title, Make.label(Text.addressLabel, .subheadline, bold: true), field, problem,
            Make.label(Text.addressHelp, .subheadline, Colour.quiet), button,
        ])
        stack.axis = .vertical
        stack.spacing = 8
        stack.setCustomSpacing(24, after: logo)
        stack.setCustomSpacing(28, after: title)
        stack.setCustomSpacing(24, after: stack.arrangedSubviews[5])

        let scroll = Make.scroll(stack)
        scroll.keyboardDismissMode = .interactive
        view.addSubview(scroll)
        NSLayoutConstraint.activate([
            scroll.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            scroll.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
            scroll.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
        ])
    }

    override func traitCollectionDidChange(_ previous: UITraitCollection?) {
        super.traitCollectionDidChange(previous)
        colourBorder()
    }

    private func colourBorder() {
        field.layer.borderColor = Colour.line.resolvedColor(with: traitCollection).cgColor
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        connect()
        return false
    }

    private func connect() {
        guard !asking else { return }
        let origin: Origin
        do { origin = try Origin.typed(field.text ?? "", debug: BuildSetting.isDebug) } catch {
            return show(Text.problem(error as? AddressError ?? .invalid))
        }
        show(nil)
        setAsking(true)
        let typed = field.text
        Task {
            let answer = await ServerCheck.ask(origin)
            setAsking(false)
            // Another address was typed meanwhile: this answer is not about it.
            guard field.text == typed else { return }
            if let text = Text.problem(answer, at: origin) { return show(text) }
            view.endEditing(true)
            onConnected?(origin)
        }
    }

    private func setAsking(_ now: Bool) {
        asking = now
        button.isEnabled = !now
        button.configuration?.title = now ? Text.checking : Text.continueLabel
    }

    private func show(_ text: String?) {
        problem.text = text
        problem.isHidden = text == nil
        if let text { UIAccessibility.post(notification: .announcement, argument: text) }
    }
}
