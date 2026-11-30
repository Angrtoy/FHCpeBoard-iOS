import UIKit

/// UIScene lifecycle delegate (required on iOS 27 SDK; compatible with iOS 15–27+).
final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private weak var hostController: WebHostViewController?

    func scene(
        _ scene: UIScene,
        willConnectTo session: UISceneSession,
        options connectionOptions: UIScene.ConnectionOptions
    ) {
        guard let windowScene = scene as? UIWindowScene else { return }
        let controller = WebHostViewController()
        let window = UIWindow(windowScene: windowScene)
        window.rootViewController = controller
        window.backgroundColor = .systemBackground
        window.makeKeyAndVisible()
        self.window = window
        self.hostController = controller
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        hostController?.setAppActive(true)
    }

    func sceneWillResignActive(_ scene: UIScene) {
        hostController?.setAppActive(false)
    }
}
